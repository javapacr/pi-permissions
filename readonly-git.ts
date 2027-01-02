/**
 * What must hold before a read-only git command may run without a prompt
 * (#39): git starts programs named by its config, by hooks and by the
 * environment. Probe order matters, so that nothing the repository supplies
 * can run during a probe. The command itself is never rewritten.
 */

import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { canonicalize } from "./canonicalize.ts";
import { isSelfContained } from "./readonly-gitdir.ts";
import { PROGRAM_FORMAT, readOnlyCallParts } from "./readonly-parse.ts";
import type { McpRegistry } from "./types.ts";

type SessionBranch = { getBranch(): ReadonlyArray<unknown> };

export type SiblingContext = {
  cwd: string;
  home: string;
  registry?: McpRegistry;
  sessionManager?: SessionBranch;
};

const FREE_SIBLINGS = new Set(["read", "grep", "find", "ls", "todo", "ask_user_question"]);

type ToolCallBlock = { type: string; id: string; name: string; arguments: Record<string, unknown> };
type MessageEntry = { type?: string; message?: { role?: string; content?: unknown } };

/**
 * Whether every call of the assistant message that made `toolCallId` leaves
 * the files alone: a sibling could write git config before git runs.
 */
export function hasOnlyReadingSiblings(toolCallId: string, ctx: SiblingContext): boolean {
  const branch = (ctx.sessionManager?.getBranch() ?? []) as ReadonlyArray<MessageEntry>;
  const content = [...branch].reverse().find((entry) => entry.type === "message" && entry.message?.role === "assistant")?.message?.content;
  if (!Array.isArray(content)) return false;
  const calls = (content as ToolCallBlock[]).filter((block) => block.type === "toolCall");
  if (!calls.some((call) => call.id === toolCallId)) return false;
  return calls.every((call) => {
    if (call.id === toolCallId || FREE_SIBLINGS.has(call.name)) return true;
    if (call.name !== "bash") return false;
    const target = canonicalize(call.name, call.arguments, ctx);
    return readOnlyCallParts(call.name, call.arguments, target) !== undefined;
  });
}

/** `GIT_*` variables that cannot start a program, write or move the repository for the listed commands. */
const HARMLESS_GIT_ENV =
  /^GIT_((EDITOR|SEQUENCE_EDITOR|PAGER|ASKPASS|TERMINAL_PROMPT|SSH|SSH_COMMAND|OPTIONAL_LOCKS|MERGE_AUTOEDIT|CONFIG_COUNT|CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_NOSYSTEM)$|(AUTHOR|COMMITTER|CONFIG_KEY|CONFIG_VALUE|SSL|PROMPT)_)/;

export function hasOnlyHarmlessGitEnv(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).every((name) => !name.startsWith("GIT_") || HARMLESS_GIT_ENV.test(name));
}

/** Keys a repository's own config may set. Any other one there might name a program. */
const LOCAL_KEYS =
  /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|hookspath)|remote\..+\.(url|fetch|pushurl|gh-resolved)|branch\..+\.(remote|merge|rebase|gh-merge-base|vscode-merge-base)|user\.(name|email|signingkey)|pull\.rebase|push\.default|extensions\.worktreeconfig|worktrunk\..+)$/s;

const FALSE_VALUES = new Set(["false", "no", "off", "0", ""]);
const LFS_FILTERS = new Set(["git-lfs clean -- %f", "git-lfs smudge -- %f", "git-lfs filter-process"]);

/** A key written without a value means true. */
const isFalse = (value: string | undefined): boolean => value !== undefined && FALSE_VALUES.has(value.toLowerCase());

/** Whether a key of the user's, the system's or the command line's config starts a program, writes a file or prints another one. A name in a key may be empty: `[filter ""]` gives `filter..clean`. */
function isRiskyOutsideRepository(key: string, value: string | undefined): boolean {
  // A path names a program, and true starts git's own monitor, which keeps running.
  if (key === "core.fsmonitor") return !isFalse(value);
  // git-lfs runs extensions and transfer agents as commands.
  if (/^lfs\.(extension|customtransfer)\.|^lfs\.(.*\.)?standalonetransferagent$/s.test(key)) return true;
  // git quotes what it cannot read in that file, and the file may be a protected one.
  if (key === "core.attributesfile") return true;
  // git log prints the names in that file.
  if (key.startsWith("mailmap.")) return true;
  if (/^(core\.alternaterefscommand|diff\.external)$|^diff\.(.*\.)?(command|textconv)$|^(hook|trace2)\./s.test(key)) return true;
  if (/^filter\.(.*\.)?(clean|smudge|process)$/s.test(key)) return !LFS_FILTERS.has(value ?? "");
  if (key === "log.showsignature" || key === "status.submodulesummary") return !isFalse(value);
  if (key === "format.pretty" || key.startsWith("pretty.")) return PROGRAM_FORMAT.test(value ?? "");
  if (key === "diff.submodule") return value !== "short";
  // Redoes the merge of a merge commit, which starts the merge drivers.
  if (key === "log.diffmerges") return /^(r|remerge)$/i.test(value ?? "");
  // A promisor remote makes git fetch a missing object, which starts the transport's programs.
  if (/^remote\.(.*\.)?promisor$/s.test(key)) return !isFalse(value);
  return /^remote\.(.*\.)?partialclonefilter$/s.test(key);
}

type ConfigVerdict = { usesLfs: boolean };

/** Reads `git config --list --show-scope -z`; undefined when a key rules out running free. */
export function checkConfig(output: string): ConfigVerdict | undefined {
  const fields = output.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) return undefined;
  let usesLfs = false;
  for (let i = 0; i < fields.length; i += 2) {
    const scope = fields[i]!;
    const entry = fields[i + 1]!;
    const newline = entry.indexOf("\n");
    const key = newline < 0 ? entry : entry.slice(0, newline);
    const value = newline < 0 ? undefined : entry.slice(newline + 1);
    if (scope === "local" || scope === "worktree") {
      if (!LOCAL_KEYS.test(key)) return undefined;
    // Apple's git gives `unknown` to the config built into it.
    } else if (scope === "global" || scope === "system" || scope === "command" || scope === "unknown") {
      if (isRiskyOutsideRepository(key, value)) return undefined;
      usesLfs ||= /^filter\./.test(key) && LFS_FILTERS.has(value ?? "");
    } else {
      return undefined;
    }
  }
  return { usesLfs };
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

export type Repository = {
  top: string;
  /** The folder all work trees share. */
  common: string;
  usesLfs: boolean;
};

export type Probe = {
  /** The git that the command's PATH finds. */
  git: string;
  cwd: string;
  /** cwd and its realpath. */
  bases: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

const PROBE_TIMEOUT_MS = 5000;
const PROBE_MAX_BYTES = 256 * 1024 * 1024;
/** The user's config can make any git write a trace to any file, so a probe may not trace. */
const PROBE_ENV = { GIT_OPTIONAL_LOCKS: "0", GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0" };

/**
 * Whether every entry of `git ls-files --stage` is a plain file for git. A
 * submodule (mode 160000) has a config of its own, and where a folder took the
 * place of an indexed file, git reads the `.git` in it.
 */
async function indexesOnlyFiles(entries: string[], top: string): Promise<boolean> {
  for (const [i, entry] of entries.entries()) {
    // A large index must not block the event loop.
    if (i % 1000 === 999) await setImmediate();
    const path = /^(?!160000)\d{6} [^\t]*\t(.+)$/s.exec(entry)?.[1];
    // U+FFFD may stand for a name that is not UTF-8.
    if (path === undefined || path.includes("\uFFFD")) return false;
    if (lstatSync(join(top, path), { throwIfNoEntry: false })?.isDirectory()) return false;
  }
  return true;
}

/** The repository at `cwd` if git can read it without starting anything of its own; throws when a probe fails. */
export async function inspectRepository({ git, cwd, bases, env, timeoutMs = PROBE_TIMEOUT_MS }: Probe): Promise<Repository | undefined> {
  const run = (...args: string[]) =>
    new Promise<string>((done, fail) => {
      execFile(
        git,
        args,
        { cwd, env: { ...env, ...PROBE_ENV }, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: PROBE_MAX_BYTES },
        (error, stdout) => (error ? fail(error) : done(stdout)),
      );
    });

  await run("-c", "safe.bareRepository=explicit", "rev-parse", "--git-dir");
  const paths = (await run("rev-parse", "--show-toplevel", "--git-common-dir", "--git-dir")).split("\n");
  const [top, commonDir, gitDir, ...rest] = paths;
  if (!top || !commonDir || !gitDir || rest.length !== 1) return undefined;

  const config = checkConfig(await run("config", "--list", "--show-scope", "-z"));
  if (!config) return undefined;

  // git prints relative paths from the real cwd.
  const from = realpathSync.native(cwd);
  const common = resolve(from, commonDir);
  if (!(await isSelfContained({ top, gitDir: resolve(from, gitDir), common }))) return undefined;

  const hook = (await run("rev-parse", "--git-path", "hooks/post-index-change")).replace(/\n$/, "");
  if (!hook || hook.includes("\n") || bases.some((base) => exists(resolve(base, hook)))) return undefined;

  const index = (await run("ls-files", "--stage", "--full-name", "-z", "--", ":/")).split("\0");
  if (index.pop() !== "" || !(await indexesOnlyFiles(index, top))) return undefined;

  return { top, common, usesLfs: config.usesLfs };
}
