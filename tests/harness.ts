/**
 * Shared harness for factory-driven FS2/FS3 tests: boots the real extension
 * against a stub pi with fully hermetic env (HOME, PI_CODING_AGENT_DIR,
 * PI_SUBAGENT_CHILD — this builder process itself runs with PI_SUBAGENT_CHILD=1,
 * so the default is an explicit delete), seeded config files, and a scripted
 * ui.select.
 *
 * Every test must `dispose()` in finally (env + temp dirs restored).
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { FSWatcher, WatchListener } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import guard from "../guard.ts";
import extension from "../index.ts";
import { markRunning, unmarkRunning } from "../required.ts";

/** A stand-in for an installed pi-subagents that can load extensions into children. */
const SUBAGENTS = fileURLToPath(new URL("./fixtures/pi-subagents/index.ts", import.meta.url));
let sessions = 0;

export type Dialog = { title: string; options: string[] };
export type Notification = { message: string; type?: string };
export type Status = { key: string; text: string | undefined };

export type HarnessOptions = {
  /** JSON written to <cwd>/.pi/permissions.json (pi-project scope). */
  projectConfig?: Record<string, unknown>;
  /** JSON written to <agentDir>/permissions.json (pi-user scope). */
  userConfig?: Record<string, unknown>;
  /** JSON written to <agentDir>/mcp.json (MCP registry input). */
  mcpConfig?: Record<string, unknown>;
  /** getFlag(name) map. */
  flags?: Record<string, unknown>;
  /** Simulate a subagent child session (PI_SUBAGENT_CHILD=1). */
  child?: boolean;
  /** Extra env vars for the boot (FS4: PI_SUBAGENT_EXTENSION_BINDINGS, PI_SUBAGENT_CHILD_AGENT). */
  env?: Record<string, string>;
  /** Tools pi.getAllTools() reports; default: pi-subagents' launch offer is registered. */
  tools?: string[];
  /** File pi reports as the source of those tools; default: a stand-in for pi-subagents. */
  toolsPath?: string;
  /** Extension commands pi.getCommands() reports, in load order; `subagents` is pi-subagents'. */
  commands?: string[];
  /** Boot the copy pi-subagents loads into every child (guard.ts). */
  required?: boolean;
  /** Whether guard.ts runs in this session besides; default: in a background child (`child`). */
  guarded?: boolean;
  /** ctx.isProjectTrusted() result. */
  trusted?: boolean;
  /** ctx.sessionManager: the session's id and file, and the file of the session that started it. */
  session?: { id?: string; file?: string; parent?: string };
  /** ctx.getSystemPrompt() result. */
  systemPrompt?: string;
  /** Session directory relative to the home directory; default: a separate temp dir. */
  cwdInHome?: string;
  /** Fake fs.watch — FS5 hot-reload tests fire events deterministically. */
  fakeWatch?: boolean;
};

export function boot(opts: HarnessOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), "piperm-h-"));
  const agentDir = mkdtempSync(join(tmpdir(), "piperm-a-"));
  const cwd = opts.cwdInHome === undefined ? mkdtempSync(join(tmpdir(), "piperm-c-")) : join(home, opts.cwdInHome);
  mkdirSync(cwd, { recursive: true });

  if (opts.projectConfig !== undefined) {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "permissions.json"), JSON.stringify(opts.projectConfig, null, 2));
  }
  if (opts.userConfig !== undefined) {
    writeFileSync(join(agentDir, "permissions.json"), JSON.stringify(opts.userConfig, null, 2));
  }
  if (opts.mcpConfig !== undefined) {
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify(opts.mcpConfig, null, 2));
  }

  const savedEnv = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_SUBAGENT_EXTENSION_BINDINGS: process.env.PI_SUBAGENT_EXTENSION_BINDINGS,
    PI_SUBAGENT_CHILD_AGENT: process.env.PI_SUBAGENT_CHILD_AGENT,
    PI_PERMISSIONS_SPAWN_POLICY: process.env.PI_PERMISSIONS_SPAWN_POLICY,
    PI_PERMISSIONS_SESSION_POLICIES: process.env.PI_PERMISSIONS_SESSION_POLICIES,
    ...Object.fromEntries(Object.keys(opts.env ?? {}).map((key) => [key, process.env[key]])),
  };
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENT_CHILD;
  if (opts.child) process.env.PI_SUBAGENT_CHILD = "1";
  // Hermetic child-side inputs regardless of the host session's own env
  // (this builder process may itself be a pi-subagents child).
  delete process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
  delete process.env.PI_SUBAGENT_CHILD_AGENT;
  delete process.env.PI_PERMISSIONS_SPAWN_POLICY;
  for (const [key, value] of Object.entries(opts.env ?? {})) process.env[key] = value;

  const dialogs: Dialog[] = [];
  const fakeWatch = opts.fakeWatch ? makeFakeWatch() : undefined;
  const notifications: Notification[] = [];
  const statuses: Status[] = [];
  const choices: string[] = [];
  const registrations = {
    flags: [] as string[],
    commands: [] as string[],
    shortcuts: [] as string[],
    events: [] as string[],
  };
  const handlers = new Map<string, (event: any, ctx: any) => Promise<any>>();
  const listeners = new Map<string, (data: unknown) => void>();
  const shortcutHandlers = new Map<string, (ctx: any) => Promise<any>>();
  const commandHandlers = new Map<string, (args: any, ctx: any) => Promise<any>>();

  const ui = {
    select: async (title: string, options: string[]): Promise<string | undefined> => {
      dialogs.push({ title, options });
      await harness.duringDialog?.();
      const choice = choices.shift();
      return typeof choice === "string" ? choice : undefined;
    },
    notify: (message: string, type?: "info" | "warning" | "error") => {
      notifications.push({ message, type });
    },
    setStatus: (key: string, text: string | undefined) => {
      statuses.push({ key, text });
    },
  };

  const stubPi = {
    registerFlag: (name: string, _def: unknown) => {
      registrations.flags.push(name);
    },
    getFlag: (name: string) => {
      if (over) throw new Error("This extension ctx is stale");
      return opts.flags?.[name];
    },
    getAllTools: () => (opts.tools ?? ["subagent", "subagent_workflow", "subagent_launch"]).map((name) => ({ name, sourceInfo: { path: opts.toolsPath ?? SUBAGENTS } })),
    getCommands: () => (opts.commands ?? []).map((name) => ({ name, source: name.startsWith("prompt:") ? "prompt" : "extension", sourceInfo: { path: name.endsWith("subagents") ? SUBAGENTS : "/other/index.ts" } })),
    events: { on: (event: string, handler: (data: unknown) => void) => void listeners.set(event, handler) },
    registerCommand: (name: string, def: { handler: (args: any, ctx: any) => Promise<void> }) => {
      registrations.commands.push(name);
      commandHandlers.set(name, def.handler);
    },
    registerShortcut: (keys: string, def: { handler: (ctx: any) => Promise<void> }) => {
      registrations.shortcuts.push(keys);
      shortcutHandlers.set(keys, def.handler);
    },
    on: (event: string, handler: (event: any, ctx: any) => Promise<any>) => {
      registrations.events.push(event);
      handlers.set(event, handler);
    },
  };

  const id = opts.session?.id ?? `s${++sessions}`;
  const sessionManager = {
    getSessionId: () => id,
    getSessionFile: () => opts.session?.file,
    getHeader: () => (opts.session?.parent ? { parentSession: opts.session.parent } : {}),
  };
  const makeCtx = (hasUI: boolean) => ({ ui, hasUI, cwd, sessionManager, ...(opts.trusted === undefined ? {} : { isProjectTrusted: () => opts.trusted }), getSystemPrompt: () => opts.systemPrompt ?? "" });
  if (opts.guarded ?? (opts.child && !opts.required)) markRunning("guard", id);

  let booted: Promise<void> | undefined;
  const ensureBooted = () => (booted ??= (opts.required ? guard : extension)(stubPi as never, fakeWatch ? { watchFn: fakeWatch.fn } : {}));

  let seq = 0;
  let over = false;
  const harness = {
    /** Runs while a dialog is open. */
    duringDialog: undefined as (() => Promise<void>) | undefined,
    home,
    sessionId: id,
    agentDir,
    cwd,
    dialogs,
    notifications,
    statuses,
    choices,
    registrations,

    boot: ensureBooted,
    sessionStart: async () => {
      await ensureBooted();
      return handlers.get("session_start")!({}, makeCtx(true));
    },
    /** pi-subagents, listed before this extension, announces the session it has bound. */
    subagentsReady: async () => {
      await ensureBooted();
      listeners.get("subagents:rpc:v1:ready")!({ session: { cwd, sessionId: id, sessionFile: opts.session?.file ?? null } });
    },
    /** pi-subagents starts a background run or a workflow. */
    subagentsStarted: async (event = "subagent:async-started") => {
      await ensureBooted();
      await listeners.get(event)!({});
    },
    /** Another extension asks pi-subagents for something over its RPC. */
    subagentsRequest: async (method: string) => {
      await ensureBooted();
      await listeners.get("subagents:rpc:v1:request")!({ version: 1, requestId: "r", method });
    },
    /** The handler that was registered for an event on the shared bus. */
    listener: (event: string) => listeners.get(event)!,
    /** The session ends; `ending`: other extensions are still handling that. */
    shutdown: async (ending = false) => {
      await handlers.get("session_shutdown")!({}, makeCtx(false));
      over = !ending;
    },
    /** Fire before_agent_start with the prompt parts pi-subagents launched the child with. */
    agentStart: async (systemPromptOptions: { customPrompt?: string; appendSystemPrompt?: string }) => {
      await ensureBooted();
      await handlers.get("before_agent_start")!({ systemPromptOptions }, makeCtx(false));
    },
    /** Write a pi-subagents agent definition into <cwd>/.pi/agents (project scope). */
    writeAgentDef: (file: string, frontmatter: Record<string, string>) => {
      const dir = join(cwd, ".pi", "agents");
      mkdirSync(dir, { recursive: true });
      const lines = Object.entries({ description: "test agent", ...frontmatter }).map(([k, v]) => `${k}: ${v}`);
      writeFileSync(join(dir, file), `---\n${lines.join("\n")}\n---\n\nAgent body.\n`);
    },

    toolCall: async (toolName: string, input: Record<string, unknown>, hasUI = true) => {
      await ensureBooted();
      return handlers.get("tool_call")!({ toolName, input, toolCallId: `t${++seq}` }, makeCtx(hasUI));
    },
    cycleMode: async () => {
      await ensureBooted();
      await shortcutHandlers.get("ctrl+shift+m")!(makeCtx(true));
    },
    /** Write a file under cwd (mid-session config mutation for FS5 tests). */
    write: (rel: string, content: string) => {
      const target = join(cwd, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    },
    permissionsCommand: async (hasUI = true) => {
      await ensureBooted();
      await commandHandlers.get("permissions")!([], makeCtx(hasUI));
    },

    /** Fire a fake watcher event on a directory (fakeWatch boots only). */
    fireWatchEvent: (dir: string, filename: string | null) => {
      if (!fakeWatch) throw new Error("fireWatchEvent requires fakeWatch: true");
      fakeWatch.fire(dir, filename);
    },
    fakeWatchHandles: fakeWatch?.handles,

    dispose: () => {
      handlers.get("session_shutdown")?.({}, makeCtx(false));
      over = true;
      unmarkRunning("guard", id);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value !== undefined) process.env[key] = value;
        else delete process.env[key];
      }
      rmSync(home, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    },
  };
  return harness;
}

export type Harness = ReturnType<typeof boot>;

/** Fake fs.watch handle + trigger surface for deterministic FS5 tests. */
export type FakeWatchHandle = {
  file: string;
  listener: WatchListener<string>;
  closed: boolean;
  onError?: (err: Error) => void;
  error(err: Error): void;
  close(): void;
  on(event: string, cb: (err: Error) => void): void;
};

export function makeFakeWatch() {
  const handles: FakeWatchHandle[] = [];
  const fn = (file: string, listener: WatchListener<string>): FSWatcher => {
    // Faithful to node:fs — watch() throws for nonexistent paths (the
    // ConfigWatcher catches and skips; re-sync retries later).
    if (!existsSync(file)) throw Object.assign(new Error(`ENOENT: no such file or directory, watch '${file}'`), { code: "ENOENT" });
    const handle: FakeWatchHandle = {
      file,
      listener,
      closed: false,
      error(err: Error) {
        handle.onError?.(err);
      },
      close() {
        handle.closed = true;
      },
      on(_event: string, cb: (err: Error) => void) {
        handle.onError = cb;
      },
    };
    handles.push(handle);
    return handle as never;
  };
  const fire = (dir: string, filename: string | null) => {
    for (const handle of handles) {
      if (!handle.closed && (handle.file === dir || handle.file === `${dir}/`)) {
        handle.listener("rename", filename);
      }
    }
  };
  return { fn, handles, fire };
}

/** try/finally wrapper so env never leaks between tests. */
export async function withHarness(
  opts: HarnessOptions,
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const h = boot(opts);
  try {
    await fn(h);
  } finally {
    h.dispose();
  }
}
