/**
 * Read-only commands run without a prompt (#39). readonly-parse.ts says which
 * commands read only; this file checks what they would read and which program
 * would run, and readonly-git.ts what git could start on the way. Anything
 * that cannot be fully checked prompts.
 */

import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { getPiAgentDir } from "./canonicalize.ts";
import { evaluate, ruleMatches, type SafetyHook } from "./evaluator.ts";
import {
  hasOnlyHarmlessGitEnv,
  hasOnlyReadingSiblings,
  inspectRepository,
  type SiblingContext,
} from "./readonly-git.ts";
import { parseReadOnly, readOnlyCallParts, type ReadOnlyPart, type Word } from "./readonly-parse.ts";
import { plainCommandMatcher } from "./rules/bash.ts";
import { foldCompiledPath, resolveCompiledPath } from "./rules/paths.ts";
import { foldName, isAutomountPath, realpathLenient } from "./safety.ts";
import type { CanonicalTarget, EvalResult, ParsedRule } from "./types.ts";

export { parseReadOnly };

/**
 * `ruled` with the deny and ask rules of each part of a read-only command added:
 * a rule for `cat .env` must also hold for `ls; cat '.env'`. A part is one
 * command, so quoted text such as `'a|b'` is never split into more.
 */
export function withPartRules(rules: ParsedRule[], target: CanonicalTarget, ruled: EvalResult): EvalResult {
  if (ruled.action === "deny" || target.piTool !== "bash") return ruled;
  const commands = (parseReadOnly(target.command ?? "") ?? []).flatMap((part) => [part.text, part.joined]);
  for (const action of ["deny", "ask"] as const) {
    if (action === ruled.action) return ruled;
    const matchedRule = rules.find(
      (rule) => rule.action === action && rule.tool === "Bash" && rule.glob !== undefined && commands.some(plainCommandMatcher(rule.glob)),
    );
    if (matchedRule) return { action, matchedRule, source: matchedRule.sources[0] };
  }
  return ruled;
}

export type ReadOnlyContext = SiblingContext & {
  rules: ParsedRule[];
  checkSafety?: SafetyHook;
};

export type ReadOnlyCall = {
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  target: CanonicalTarget;
};

const BUILTINS = new Set(["echo", "pwd"]);
const READS_NO_PATH = new Set(["echo", "which", "pwd"]);
/**
 * Any other command can wait and hold back a git that comes after it, until its
 * config has changed: `tail -f`, or a git that reads a pipe or has a slow pattern.
 */
const MAY_PRECEDE_GIT = new Set(["echo", "pwd"]);

/** Each path is looked up many times, so a longer command would freeze pi. */
const MAX_CHECKED_TEXTS = 100;
const MAX_CHECKED_CHARS = 16_384;
const MAX_CHECKED_FOLDERS = 1000;

function isInside(path: string, folder: string): boolean {
  const child = foldName(path);
  const parent = foldName(folder);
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

function canAccess(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

/**
 * Apple's /usr/bin/git starts the git that `xcrun_db` names, a cache in the
 * user's temp folder that the user's account can write to.
 */
const isAppleShim = (realProgram: string): boolean => process.platform === "darwin" && realProgram === "/usr/bin/git";

/**
 * The program bash would run for `name`; undefined when there is none, or when
 * the agent could have supplied it: in the work folders (`writable`), in a file
 * the user's account can write to, or found through a PATH entry that follows
 * the current folder. A link to a program of another name, such as a mise shim,
 * starts what that program's own config says.
 */
function findProgram(name: string, path: string, writable: string[]): string | undefined {
  for (const folder of path.split(":")) {
    if (!isAbsolute(folder)) return undefined;
    const program = join(folder, name);
    if (!canAccess(program, constants.X_OK) || !statSync(program).isFile()) continue;
    const real = realpathLenient(program);
    if (canAccess(program, constants.W_OK) || basename(real) !== name || isAppleShim(real)) return undefined;
    return [program, real].some((each) => writable.some((root) => isInside(each, root))) ? undefined : program;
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

type PathContext = ReadOnlyContext & {
  /** The `Read` deny and ask rules, for paths passed through `foldName`. */
  foldedRules: ParsedRule[];
};

/** The deny and ask rules, those with a path also for the place they name through links. */
function withResolvedRules(rules: ParsedRule[], bases: string[]): ParsedRule[] {
  const real = (path: string) => (isAutomountPath(path) ? path : realpathLenient(path));
  return rules
    .filter((rule) => rule.action !== "allow")
    .flatMap((rule) => {
      const places = rule.tool === "Read" && rule.path ? resolveCompiledPath(rule.path, bases, real) : [];
      return [rule, ...places.map((path) => ({ ...rule, path }))];
    });
}

/** Whether neither the floor nor a Read deny or ask rule stops a read of `path`, as written or resolved. */
function mayRead(path: string, isRecursive: boolean, ctx: PathContext): boolean {
  if (isAutomountPath(path)) return false;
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
    if (action === "deny" || action === "ask") return false;
    // On macOS `.ENV` opens `.env`. Over-folding only makes a command prompt.
    return !ctx.foldedRules.some((rule) => ruleMatches(rule, { ...target, path: foldName(each) }));
  });
}

function mayReadWord(word: Word, text: string, bases: string[], isRecursive: boolean, ctx: PathContext): boolean {
  if (climbsBack(text, word.tilde)) return false;
  const expanded = word.tilde && text.startsWith("~") ? ctx.home + text.slice(1) : text;
  return bases.every((base) => mayRead(resolve(base, expanded), isRecursive, ctx));
}

/** Every word counts, flags too: BSD tools take a flag after the first operand for a file. */
function mayReadPaths(part: ReadOnlyPart, cwdBases: string[], ctx: PathContext): boolean {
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
function mayReadGitPaths(part: ReadOnlyPart, cwdBases: string[], roots: string[], ctx: PathContext): boolean {
  const bases = [...new Set(roots)];
  return (
    cwdBases.every((base) => mayRead(base, false, ctx)) &&
    part.args.every((word) => gitPathTexts(word.value).every((text) => mayReadWord(word, text, bases, false, ctx)))
  );
}

/** Counts before any lookup. */
function isTooLongToCheck(parts: ReadOnlyPart[]): boolean {
  const words = parts.filter(({ name }) => !READS_NO_PATH.has(name)).flatMap(({ name, args }) => args.map(({ value }) => ({ name, value })));
  const count = words.reduce((sum, { name, value }) => sum + (name === "git" ? value.split(":").length : 1), parts.length);
  if (count > MAX_CHECKED_TEXTS) return true;
  const text = words.flatMap(({ name, value }) => (name === "git" ? gitPathTexts(value) : [value])).join("");
  return text.length > MAX_CHECKED_CHARS || text.split("/").length > MAX_CHECKED_FOLDERS;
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

async function allowsGit({ parts, toolCallId, path, git, cwdBases, tops }: GitRun, ctx: PathContext): Promise<boolean> {
  if (!hasOnlyReadingSiblings(toolCallId, ctx) || !hasOnlyHarmlessGitEnv(process.env)) return false;
  const repository = await inspectRepository({ git, cwd: ctx.cwd, bases: cwdBases, env: { ...process.env, PATH: path } });
  // git reads files there that no word of the command names.
  if (!repository || !mayRead(repository.common, true, ctx)) return false;
  const roots = [...cwdBases, ...tops, ...withRealpaths([repository.top])];
  if (!findProgram("git", path, roots) || (repository.usesLfs && !findProgram("git-lfs", path, roots))) return false;
  return parts.every((part) => mayReadGitPaths(part, cwdBases, roots, ctx));
}

/** Whether the call only reads what it may read, and can be run without a prompt. Any doubt or error: no. */
export async function runsReadOnly(call: ReadOnlyCall, session: ReadOnlyContext): Promise<boolean> {
  try {
    const parts = readOnlyCallParts(call.toolName, call.input, call.target);
    if (!parts || isTooLongToCheck(parts) || hasShellStartup(process.env)) return false;
    const names = parts.map(({ name }) => name);
    if (!names.slice(0, Math.max(names.lastIndexOf("git"), 0)).every((name) => MAY_PRECEDE_GIT.has(name))) return false;
    const cwdBases = withRealpaths([session.cwd]);
    const tops = cwdBases.map(repositoryTopAbove).filter((top) => top !== undefined);
    const writable = [...cwdBases, ...tops];
    const rules = withResolvedRules(session.rules, writable);
    const foldedRules = rules.flatMap((rule) => (rule.tool === "Read" && rule.path ? [{ ...rule, path: foldCompiledPath(rule.path, foldName) }] : []));
    const ctx = { ...session, rules, foldedRules };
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
