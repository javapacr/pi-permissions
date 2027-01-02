/**
 * Read-only commands run without a prompt (#39). readonly-parse.ts says which
 * commands read only; this file checks what they would read and which program
 * would run, and readonly-git.ts what git could start on the way. Anything
 * that cannot be fully checked prompts.
 */

import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getPiAgentDir } from "./canonicalize.ts";
import { evaluate, type SafetyHook } from "./evaluator.ts";
import {
  hasOnlyHarmlessGitEnv,
  hasOnlyReadingSiblings,
  inspectRepository,
  type SiblingContext,
} from "./readonly-git.ts";
import { parseReadOnly, readOnlyCallParts, type ReadOnlyPart, type Word } from "./readonly-parse.ts";
import { realpathLenient } from "./safety.ts";
import type { CanonicalTarget, EvalResult, ParsedRule } from "./types.ts";

export { parseReadOnly };

/**
 * `ruled` with the deny and ask rules of each part of a read-only command added:
 * a rule for `cat .env` must also hold for `ls; cat '.env'`.
 */
export function withPartRules(rules: ParsedRule[], target: CanonicalTarget, ruled: EvalResult): EvalResult {
  if (ruled.action === "deny" || target.piTool !== "bash") return ruled;
  const verdicts = (parseReadOnly(target.command ?? "") ?? [])
    .flatMap((part) => [part.text, part.joined])
    .map((command) => evaluate(rules, { spec: `Bash(${command})`, family: "bash", tool: "Bash", piTool: "bash", command }));
  const denied = verdicts.find((verdict) => verdict.action === "deny");
  if (denied) return denied;
  if (ruled.action === "ask") return ruled;
  return verdicts.find((verdict) => verdict.action === "ask") ?? ruled;
}

export type ReadOnlyContext = SiblingContext & {
  rules: ParsedRule[];
  checkSafety?: SafetyHook;
  /** Absolute paths, `~` already expanded. */
  protectedPaths: string[];
};

export type ReadOnlyCall = {
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  target: CanonicalTarget;
};

const BUILTINS = new Set(["echo", "pwd"]);
const READS_NO_PATH = new Set(["echo", "which", "pwd"]);

/** Over-folds on purpose: a wrong match only makes a command prompt. */
const fold = (path: string): string => path.normalize("NFKD").toLowerCase();

function isInside(path: string, folder: string): boolean {
  const child = fold(path);
  const parent = fold(folder);
  return child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

const withRealpaths = (paths: string[]): string[] => [...new Set(paths.flatMap((path) => [path, realpathLenient(path)]))];

/** The nearest folder at or above `from` that holds a `.git`. */
function repositoryTopAbove(from: string): string | undefined {
  for (let folder = from; ; folder = dirname(folder)) {
    if (lstatSync(join(folder, ".git"), { throwIfNoEntry: false })) return folder;
    if (dirname(folder) === folder) return undefined;
  }
}

/** The PATH pi gives the bash tool. */
function shellPath(): string {
  const current = process.env.PATH ?? "";
  const binDir = join(getPiAgentDir(), "bin");
  if (current.split(":").includes(binDir)) return current;
  return [binDir, current].filter(Boolean).join(":");
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The program bash would run for `name`; undefined when there is none, or when
 * the agent could have put it there: in a folder it may write to, or found
 * through a PATH entry that follows the current folder.
 */
function findProgram(name: string, path: string, writable: string[]): string | undefined {
  for (const folder of path.split(":")) {
    if (!isAbsolute(folder)) return undefined;
    const program = join(folder, name);
    if (!isExecutableFile(program)) continue;
    return withRealpaths([program]).some((each) => writable.some((root) => isInside(each, root))) ? undefined : program;
  }
  return undefined;
}

/** bash runs `BASH_ENV` and exported functions, which can replace any command. */
const hasShellStartup = (env: NodeJS.ProcessEnv): boolean =>
  Object.keys(env).some((name) => name === "BASH_ENV" || name.startsWith("BASH_FUNC_"));

/** Whether `..` follows a name, where a symlink can make it lead elsewhere than the text says. */
function climbsBack(path: string, startsWithName: boolean): boolean {
  let hasName = startsWithName;
  return path.split("/").some((segment) => {
    if (segment === "..") return hasName;
    if (segment !== "" && segment !== ".") hasName = true;
    return false;
  });
}

const hasReadRule = (rules: ParsedRule[]): boolean =>
  rules.some((rule) => rule.action !== "allow" && (rule.toolGlob === "*" || (rule.family === "path" && rule.tool === "Read")));

/** Whether neither the floor nor a Read deny or ask rule stops a read of `path`, as written or resolved. */
function mayRead(path: string, isRecursive: boolean, ctx: ReadOnlyContext): boolean {
  return withRealpaths([path]).every((each) => {
    // The floor looks inside a folder only for the searching tools.
    const target: CanonicalTarget = {
      spec: `Read(${each})`,
      family: "path",
      tool: "Read",
      piTool: isRecursive ? "grep" : "read",
      path: each,
      pathCandidates: [each],
    };
    const { action } = evaluate(ctx.rules, target, { checkSafety: ctx.checkSafety });
    return action !== "deny" && action !== "ask";
  });
}

function mayReadWord(word: Word, text: string, bases: string[], isRecursive: boolean, ctx: ReadOnlyContext): boolean {
  if (climbsBack(text, word.tilde)) return false;
  const expanded = word.tilde && text.startsWith("~") ? ctx.home + text.slice(1) : text;
  return bases.every((base) => mayRead(resolve(base, expanded), isRecursive, ctx));
}

/** Every word counts, flags too: BSD tools take a flag after the first operand for a file. */
function mayReadPaths(part: ReadOnlyPart, cwdBases: string[], ctx: ReadOnlyContext): boolean {
  if (READS_NO_PATH.has(part.name)) return true;
  if (part.isRecursive && hasReadRule(ctx.rules)) return false;
  return (
    cwdBases.every((base) => mayRead(base, part.isRecursive, ctx)) &&
    part.args.every((word) => mayReadWord(word, word.value, cwdBases, part.isRecursive, ctx))
  );
}

/** The word and, for `rev:path`, what follows each `:`. */
function gitPathTexts(value: string): string[] {
  return [value, ...[...value.matchAll(/:/g)].map((colon) => value.slice(colon.index + 1))];
}

/** `roots`: the cwd and the repository top, in each of their spellings. */
function mayReadGitPaths(part: ReadOnlyPart, cwdBases: string[], roots: string[], ctx: ReadOnlyContext): boolean {
  const bases = [...new Set(roots)];
  const folders = part.isRecursive ? bases : cwdBases;
  return (
    folders.every((folder) => mayRead(folder, part.isRecursive, ctx)) &&
    part.args.every((word) => gitPathTexts(word.value).every((text) => mayReadWord(word, text, bases, part.isRecursive, ctx)))
  );
}

/** A protected file that was ever committed can be printed from the history, deleted or not. */
function holdsProtectedPath(roots: string[], protectedPaths: string[]): boolean {
  const folders = withRealpaths(roots);
  return withRealpaths(protectedPaths).some((path) => folders.some((folder) => isInside(path, folder)));
}

type GitRun = {
  parts: ReadOnlyPart[];
  toolCallId: string;
  /** The PATH the command gets, and the git it finds there. */
  path: string;
  git: string;
  cwdBases: string[];
  /** The repository folders above the cwd, as the cwd spells them. */
  tops: string[];
};

async function allowsGit({ parts, toolCallId, path, git, cwdBases, tops }: GitRun, ctx: ReadOnlyContext): Promise<boolean> {
  const hasRecursive = parts.some((part) => part.isRecursive);
  if (hasRecursive && hasReadRule(ctx.rules)) return false;
  if (!hasOnlyReadingSiblings(toolCallId, ctx) || !hasOnlyHarmlessGitEnv(process.env)) return false;
  const repository = await inspectRepository({ git, cwd: ctx.cwd, bases: cwdBases, env: { ...process.env, PATH: path } });
  // git reads files there that no word of the command names.
  if (!repository || !mayRead(repository.common, true, ctx)) return false;
  const roots = [...cwdBases, ...tops, ...withRealpaths([repository.top])];
  if (!findProgram("git", path, roots) || (repository.usesLfs && !findProgram("git-lfs", path, roots))) return false;
  if (hasRecursive && holdsProtectedPath([...repository.historyRoots, ...tops], ctx.protectedPaths)) return false;
  return parts.every((part) => mayReadGitPaths(part, cwdBases, roots, ctx));
}

/** Whether the call only reads what it may read, and can be run without a prompt. Any doubt or error: no. */
export async function runsReadOnly(call: ReadOnlyCall, ctx: ReadOnlyContext): Promise<boolean> {
  try {
    const parts = readOnlyCallParts(call.toolName, call.input, call.target);
    if (!parts || hasShellStartup(process.env)) return false;
    const cwdBases = withRealpaths([ctx.cwd]);
    const tops = cwdBases.map(repositoryTopAbove).filter((top) => top !== undefined);
    const writable = [...cwdBases, ...tops];
    const path = shellPath();
    const programs = new Map(
      parts.filter(({ name }) => !BUILTINS.has(name)).map(({ name }) => [name, findProgram(name, path, writable)]),
    );
    if ([...programs.values()].includes(undefined)) return false;
    // macOS grep takes options from it.
    if (programs.has("grep") && process.env.GREP_OPTIONS !== undefined) return false;
    if (!parts.filter(({ name }) => name !== "git").every((part) => mayReadPaths(part, cwdBases, ctx))) return false;
    const git = programs.get("git");
    const gitParts = parts.filter(({ name }) => name === "git");
    return git === undefined || (await allowsGit({ parts: gitParts, toolCallId: call.toolCallId, path, git, cwdBases, tops }, ctx));
  } catch {
    return false;
  }
}
