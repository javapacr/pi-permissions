/**
 * Loads this extension into every local child (#29). pi-subagents loads no
 * extension of the parent into a foreground child, nor into an agent whose
 * `extensions` list leaves it out. What a host registers with
 * `registerRequiredChildExtensions` it does load there, and it refuses the start
 * when that fails.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getPiAgentDirSafe, subagentsPackage } from "./child.ts";
import { LAUNCH_TOOL, WORKFLOW_TOOL } from "./spawn.ts";

export const GUARD_FILE = fileURLToPath(new URL("./guard.ts", import.meta.url));
const ID = "pi-permissions";

export type Registration = { dispose(): void };
type RequiredExtensions = {
  registerRequiredChildExtensions?: (input: { sessionId: string; extensions: Array<{ id: string; path: string }>; requireForAllRunners?: boolean }) => Registration;
};
/** `problem`: why children of this session may run without this extension. */
export type Requirement = {
  registration?: Registration;
  problem?: string;
  /** The real name of the agent pi-subagents starts for this one; undefined when it cannot tell. */
  agentNamed?: (agent: string, cwd: string, projectTrusted: boolean | undefined) => Promise<string | undefined>;
};
type Preflight = {
  resolveSubagentLaunchContract?: (input: { agent: string; cwd: string; projectTrusted?: boolean }) => Promise<{ ok: boolean; contract?: { agent?: { name?: unknown } } }>;
};

/** Where pi-subagents keeps the registrations, by session id; undefined when this version keeps them otherwise. */
function registrations(): Map<unknown, unknown> | undefined {
  const store = globalThis as { [key: symbol]: { version?: unknown; bySession?: unknown } | undefined };
  const registry = store[Symbol.for("pi-subagents.required-child-extensions.v1")] ??= { version: 1, bySession: new Map() };
  return registry.version === 1 && registry.bySession instanceof Map ? registry.bySession : undefined;
}

/** Whether the registration another extension made for this session names this extension too. */
function heldByAnother(sessionId: string): boolean {
  const entries = registrations()?.get(sessionId);
  return Array.isArray(entries) && entries.some((entry: { path?: unknown } | null) => entry?.path === realpathSync(GUARD_FILE));
}

/**
 * Registers at once, for a start that is already on its way: pi-subagents'
 * own function has to be loaded first, and the child would not wait for that.
 * The caller replaces this entry through that function as soon as it is there.
 */
export function claimSession(sessionId: string): Registration | undefined {
  const bySession = registrations();
  if (!bySession || bySession.has(sessionId)) return undefined;
  const entries = Object.freeze([Object.freeze({ id: ID, path: realpathSync(GUARD_FILE) })]);
  bySession.set(sessionId, entries);
  return { dispose: () => void (bySession.get(sessionId) === entries && bySession.delete(sessionId)) };
}

/**
 * The pi-subagents that is emitting the event this is called from, by the files
 * on the call stack. It finds the package where its tools and commands are all
 * hidden, and only names code that is running already.
 */
export function emittingPackage(): string | undefined {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  const stack = new Error().stack ?? "";
  Error.stackTraceLimit = limit;
  const files = stack.split("\n").flatMap((line) => line.match(/(file:\/\/\S+|(?:\/|[A-Za-z]:\\).*):\d+:\d+\)?$/)?.[1] ?? [])
    .map((file) => (file.startsWith("file:") ? fileURLToPath(file) : file));
  for (const dir of new Set(files.map((file) => dirname(file)))) {
    const found = dir === dirname(GUARD_FILE) ? undefined : subagentsPackage(join(dir, "x"));
    if (found) return found;
  }
  return undefined;
}

/** The installed pi-subagents, by the files that registered its tools and commands; a `--tools` list can hide the tools. */
function findSubagents(pi: ExtensionAPI): { dir?: string; copied?: boolean } {
  const tools = pi.getAllTools?.() ?? [];
  const tool = tools.find(({ name }) => name === "subagent");
  // A project can bring prompts and skills from any folder; only an extension is running code already.
  const commands = (pi.getCommands?.() ?? []).filter(({ source }) => source === "extension");
  const sources = [tool, ...tools, ...commands].map((each) => each?.sourceInfo?.path);
  for (const path of new Set(sources)) {
    const dir = subagentsPackage(path);
    if (dir) return { dir };
  }
  // `--tools` can hide its tools and `enableSlashCommands: false` its commands; where both do, its events show it (emittingPackage).
  return { copied: tools.some(({ name }) => name === LAUNCH_TOOL || name === WORKFLOW_TOOL) || commands.some(({ name }) => name === "subagents-doctor") };
}

const modules = new Map<string, Promise<unknown>>();
/**
 * A file pi-subagents exports, resolved from its own package: a bare import
 * finds nothing from another git install. Loaded once, because pi's module
 * loader gives the second of two imports under way at the same time nothing.
 */
function subagentsModule(dir: string, name: string): Promise<unknown> {
  const key = JSON.stringify([dir, name]);
  const load = async () => await import(pathToFileURL(createRequire(join(dir, "package.json")).resolve(`pi-subagents/${name}`)).href) as unknown;
  if (!modules.has(key)) {
    const loading = load();
    modules.set(key, loading);
    loading.catch(() => modules.delete(key));
  }
  return modules.get(key)!;
}

/**
 * Loads pi-subagents' registration; the function it returns registers at once.
 * The result is empty without pi-subagents: then there are no children.
 * `announced`: pi-subagents said it is there, from this package if that is known.
 */
export async function prepareRequirement(pi: ExtensionAPI, announced?: { dir: string | undefined }): Promise<(sessionId: string) => Requirement> {
  const found = findSubagents(pi);
  const dir = found.dir ?? announced?.dir;
  // Another extension's `subagent` tool is not this one's business; a renamed copy of pi-subagents is.
  if (!dir) return () => (found.copied || announced ? { problem: "pi-subagents runs here, but not from a package named pi-subagents, so this extension cannot find its files" } : {});
  const agentNamed: Requirement["agentNamed"] = async (agent, cwd, projectTrusted) => {
    try {
      // pi-subagents leaves out the agents of a project that is not trusted.
      const result = await (await subagentsModule(dir, "preflight") as Preflight).resolveSubagentLaunchContract?.({ agent, cwd, ...(projectTrusted === undefined ? {} : { projectTrusted }) });
      const name = result?.contract?.agent?.name;
      return typeof name === "string" ? name : undefined;
    } catch {
      return undefined; // no such file in an older version
    }
  };
  let register: RequiredExtensions["registerRequiredChildExtensions"];
  try {
    register = (await subagentsModule(dir, "required-child-extensions") as RequiredExtensions).registerRequiredChildExtensions;
    if (typeof register !== "function") throw new Error("registerRequiredChildExtensions is missing");
  } catch (error) {
    const problem = `the pi-subagents in ${dir} cannot load it there (${messageOf(error)}); update pi-subagents and restart pi`;
    return () => ({ problem });
  }
  return (sessionId) => {
    try {
      return { agentNamed, registration: register({ sessionId, extensions: [{ id: ID, path: GUARD_FILE }] }) };
    } catch (error) {
      if (heldByAnother(sessionId)) return { agentNamed };
      return {
        agentNamed,
        problem: `it could not be registered for them (${messageOf(error)}). If another extension registers required child extensions, `
          + `add ${GUARD_FILE} to its list, load it before pi-permissions, and restart pi`,
      };
    }
  };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0];

/** A top-level session after this extension's `session_shutdown`. `over`: pi has run the other extensions' handlers as well. */
type EndedSession = { registration?: Registration | undefined; over: () => boolean };
/** Those whose registration still stands, for the children they are still starting. */
function endedSessions(): EndedSession[] {
  const store = globalThis as { [key: symbol]: EndedSession[] | undefined };
  return store[Symbol.for("pi-permissions.ended-registrations")] ??= [];
}
export const releaseLater = (session: EndedSession) => void endedSessions().push(session);
export function releaseEndedSessions(): void {
  for (const { registration } of endedSessions().splice(0)) registration?.dispose();
}
/** Whether a session of this process is still shutting down, so that an extension loading now may belong to one of its children. */
export const sessionEnding = (): boolean => endedSessions().some(({ over }) => !over());

/** Session ids in which a copy of this extension runs, by copy. On globalThis: every session loads its own copy of this module. */
function running(copy: "index" | "guard"): Set<string> {
  const store = globalThis as { [key: symbol]: Set<string> | undefined };
  return store[Symbol.for(`pi-permissions.running-${copy}`)] ??= new Set();
}
export const markRunning = (copy: "index" | "guard", sessionId: string) => void running(copy).add(sessionId);
export const unmarkRunning = (copy: "index" | "guard", sessionId: string) => void running(copy).delete(sessionId);
export const isRunning = (copy: "index" | "guard", sessionId: string) => running(copy).has(sessionId);

/**
 * pi-subagents resumes interrupted workflows at session start. Loaded before
 * this extension, it can start their foreground children before the guard is
 * registered, when another extension in between is slow. Nothing shows that
 * afterwards, so the order itself is reported.
 */
export function lateWarning(pi: ExtensionAPI): string | undefined {
  const commands = pi.getCommands?.() ?? []; // in load order
  const own = commands.findIndex(({ name, source }) => source === "extension" && /^permissions(:\d+)?$/.test(name));
  const theirs = commands.findIndex(({ sourceInfo }) => subagentsPackage(sourceInfo?.path) !== undefined);
  if (own === -1 || theirs === -1 || own < theirs) return undefined;
  try {
    const config = JSON.parse(readFileSync(join(getPiAgentDirSafe(undefined), "extensions", "subagent", "config.json"), "utf8")) as { autoResume?: unknown } | null;
    if (config?.autoResume === false) return undefined;
  } catch {
    // no config: workflows are resumed
  }
  return "pi-permissions loads after pi-subagents, and this version of pi-subagents does not announce its sessions, so a workflow resumed at startup can run a foreground subagent before the rules are in place. "
    + "List pi-permissions before pi-subagents in packages.";
}

/** Session start warning for a {@link Requirement} with a problem. */
export function unguardedWarning(problem: string): string {
  return `pi-permissions is not loaded into the subagents of this session: ${problem}. Until then, starts that run in the foreground, `
    + `or can, are blocked (not those of /run and other commands), and background agents with an extensions list of their own run without its rules.`;
}

export function unguardedReason(spec: string, problem: string): string {
  return `Blocked by child permission policy: ${spec} can run a subagent in the foreground, where pi-permissions is not loaded, `
    + `so no rule would apply to it: ${problem}. `
    + `Until then, start the agent in the background with subagent: omit async or pass async: true (an agent file with async: false needs async: true).`;
}
