/**
 * pi-permissions — Claude-Code-parity permission engine for pi.
 *
 * FS4: pi-subagents enforcement — child mode inheritance (D8 snapshot via
 * input.extensionBindings → PI_SUBAGENT_EXTENSION_BINDINGS, Step-0-verified),
 * per-agent permissionMode overrides, Agent(name) spawn gating in the parent,
 * and the mode-aware child baseline (prompt decisions fail closed with a
 * surface-to-parent reason). FS2+FS3: modes engine + ask UX. Skeleton pieces (flags, Shift+Tab cycling,
 * /permissions dialog, status bar) ported from @zackify/pi-claude-permissions
 * v1.0.6 (MIT, © 2026 Zach — see NOTICE); enforcement is the FS1 rule engine
 * (canonicalize → evaluate) composed with the 4-mode baselines, the always-on
 * safety floor, and the single ask dialog:
 *
 *   canonicalize → safety floor → deny → ask → mode baseline → allow
 *
 * Invariant (D7 + backlog FS2): deny > ask > mode baseline > allow. Ask
 * prompts even in bypass. Allow rules are consulted only where they change
 * the outcome (default mode; acceptEdits for non-edit tools) —
 * production-support skips the allow pass entirely.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { CanonicalTarget, EvalResult, McpRegistry, ParsedRule } from "./types.ts";
import {
  DEFAULT_MODE,
  PRODUCTION_SUPPORT_ENDED_MESSAGE,
  PRODUCTION_SUPPORT_MESSAGE,
  SHIFT_TAB_ORDER,
  BUILT_IN_MODES,
  getModeMeta,
  isValidMode,
  normalizeMode,
} from "./modes.ts";
import type { PermissionMode } from "./modes.ts";
import { loadRules } from "./loader.ts";
import type { LoadedConfig } from "./types.ts";
import { ConfigWatcher, watchedConfigFiles } from "./watch.ts";
import type { WatchFn } from "./watch.ts";
import {
  diagnosticsSections,
  renderAll,
  rulesStatusText,
} from "./diagnostics.ts";
import type { DiagnosticsState, ModeOrigin } from "./diagnostics.ts";
import { buildDefaultMcpRegistry, canonicalize, getPiAgentDir } from "./canonicalize.ts";
import { evaluate } from "./evaluator.ts";
import type { EvaluateOptions } from "./evaluator.ts";
import { DEFAULT_PROTECTED_PATHS, makeSafetyFloor } from "./safety.ts";
import { AskCache, resolveAsk } from "./ask.ts";
import {
  CHILD_AGENT_ENV,
  childAskReason,
  childModeReason,
  injectModeBinding,
  readInheritedMode,
  resolveChildMode,
} from "./child.ts";
import { matchBashRule } from "./rules/bash.ts";
import { parseRuleSpec } from "./rules/parse.ts";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LAUNCH_MODES,
  MODE_CARRIER_TYPE,
  SUMMARY_SYSTEM_PROMPT,
  buildLaunchCommand,
  contentText,
  expandAllowlist,
  hasModelTurns,
  isRoleMode,
  matchesAllowlist,
  narrowList,
  parseAgentsFlag,
  resolveRolePreset,
  transcriptForSummary,
} from "./roles.ts";
import type { ModeCarrier, RoleId, RolePreset } from "./roles.ts";
import { launchInPane, sessionName, writeBrief } from "./launch.ts";

/** This module's own path — propagated with `-e` when pi-permissions was loaded that way. */
const SELF_PATH = fileURLToPath(import.meta.url);

/** True when the running pi loaded this extension via `-e/--extension <path>` (not installed). */
function loadedViaExtensionFlag(): boolean {
  const argv = process.argv;
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] !== "-e" && argv[i] !== "--extension") continue;
    const p = resolve(argv[i + 1]!);
    if (p === SELF_PATH || p === dirname(SELF_PATH)) return true;
  }
  return false;
}

type UiContext = {
  ui: any;
  hasUI?: boolean;
  cwd?: string;
};

/** Free by nature in every non-bypass baseline (no side effects to gate). */
const FREE_PI_TOOLS = new Set(["todo", "ask_user_question"]);

/** Optional production-identical injection points (tests pass fakes). */
export type ExtensionDeps = {
  /** fs.watch replacement — hermetic tests drive events deterministically. */
  watchFn?: WatchFn;
};

export default async function permissionExtension(pi: ExtensionAPI, deps: ExtensionDeps = {}) {
  pi.registerFlag("permission-agents", {
    description: "Comma-separated subagent allowlist for this session (`-` = none); narrows a role preset",
    type: "string",
    default: "",
  });
  pi.registerFlag("permission-mode", {
    description: "Permission mode (default, acceptEdits, production-support, bypassPermissions, ideation, team-lead)",
    type: "string",
    default: "",
  });
  pi.registerFlag("dangerously-skip-permissions", {
    description: "Bypass permission prompts (deny/ask rules and the safety floor still apply)",
    type: "boolean",
    default: false,
  });

  const home = homedir();
  const isChild = process.env.PI_SUBAGENT_CHILD === "1";

  // FS4 child-side inheritance inputs, read once at load (snapshot at child
  // startup — never live-tracked). The parent's tool_call hook injected the
  // mode snapshot via input.extensionBindings; pi-subagents carried it into
  // this process's env (Step-0-verified channel).
  const inheritedMode = isChild ? readInheritedMode() : undefined;
  const childAgentName = isChild ? (process.env[CHILD_AGENT_ENV]?.trim() || undefined) : undefined;
  let childMode: PermissionMode = "bypassPermissions"; // floor until resolved

  // Session state — loaded at session_start (lazy fallback in tool_call);
  // FS5 hot-reload re-loads on the next tool call after any watched
  // rule/config/registry file changes (children run without a watcher —
  // per-spawn processes read fresh state at startup, mode snapshot fixed).
  let rules: ParsedRule[] = [];
  let rulesLoaded = false;
  let lastLoaded: LoadedConfig | undefined;
  let registry: McpRegistry | undefined;
  let evaluateOpts: EvaluateOptions = {};
  let readOnlyBash: string[] = [];
  let childrenKeys: Record<string, unknown> | undefined;
  const watcher = new ConfigWatcher(deps.watchFn);
  let lastLoadTime = new Date(0).toISOString();

  let mode: PermissionMode = DEFAULT_MODE;
  let modeOrigin: ModeOrigin = "hard-default";
  const cache = new AskCache();
  let psInjectionPending = false;
  let psEndedPending = false;

  // Role-mode state (roles.ts). Restrictions land only in a session's first
  // system message (session_start / first before_agent_start) — never as
  // mid-conversation deltas (D5).
  /**
   * One-shot first-turn message for a role/switch session: the role framing,
   * or the handoff (framing + summary) carried by a team-lead switch. Returned
   * from the first before_agent_start so it lands AFTER the first system
   * message, in the same position on every replay (a seeded entry written
   * before the first request sat ahead of the system message and was
   * re-positioned on the second request — a one-time prefix-cache miss).
   */
  let roleFramingPending = false;
  let pendingRoleMessage: string | undefined;
  /** Re-apply the role tool allowlist in the first before_agent_start (still pre-first-request). */
  let roleToolsRecheck = false;
  /** Mode active before the current role (exit target). */
  let rolePreviousMode: PermissionMode | undefined;
  /** Tool set to restore when leaving a role. */
  let roleRestoreTools: string[] | undefined;
  /** `--permission-agents` narrowing (applies in any mode when set). */
  let agentsOverride: string[] | undefined;
  /** Every skill seen in this session (name → SKILL.md path), captured before filtering. */
  const knownSkills = new Map<string, string>();
  const selfLoadedViaFlag = loadedViaExtensionFlag();

  const reloadState = async (cwd: string) => {
    const loaded = await loadRules({ cwd });
    rules = loaded.rules;
    rulesLoaded = true;
    lastLoaded = loaded;
    lastLoadTime = new Date().toISOString();
    registry = buildDefaultMcpRegistry(cwd);
    const protectedPaths = (loaded.keys.protectedPaths ?? DEFAULT_PROTECTED_PATHS).map((path) =>
      path.startsWith("~/") ? resolve(home, path.slice(2)) : resolve(path),
    );
    evaluateOpts = { checkSafety: makeSafetyFloor({ home, protectedPaths, cwd }) };
    readOnlyBash = loaded.keys.productionSupport?.readOnlyBash ?? [];
    childrenKeys = loaded.keys.children;
    return loaded;
  };

  const updateStatus = (ctx: UiContext) => {
    // Rule counts first, mode second — the mode entry stays the LAST status
    // write (existing consumers assert on it; counts are a separate footer slot).
    if (lastLoaded) {
      ctx.ui.setStatus("permissions-rules", rulesStatusText(lastLoaded.rules, lastLoaded.issues));
    }
    const meta = getModeMeta(mode);
    ctx.ui.setStatus("permissions", `${meta.status} ${meta.label}`);
  };

  // ── Role engine helpers ────────────────────────────────────────────────

  /** Effective preset for a role (config `roles.<id>` replaces per list; `framing` may be a file path). */
  const presetFor = (role: RoleId): RolePreset => {
    const block = lastLoaded?.keys.roles?.[role] as Record<string, unknown> | undefined;
    let framing: string | undefined;
    const raw = block && typeof block.framing === "string" ? block.framing : undefined;
    if (raw) {
      const path = raw.startsWith("~/") ? resolve(home, raw.slice(2)) : resolve(raw);
      try {
        framing = existsSync(path) ? readFileSync(path, "utf-8") : raw;
      } catch {
        framing = raw;
      }
    }
    return resolveRolePreset(role, lastLoaded?.keys.roles, framing);
  };

  /** The active role's preset, or undefined outside role modes. */
  const activePreset = (): RolePreset | undefined => (isRoleMode(mode) ? presetFor(mode) : undefined);

  /** Agents allowlist in force: `--permission-agents` narrows the role preset (or stands alone). */
  const effectiveAgents = (): string[] | undefined => {
    const preset = activePreset();
    if (!preset) return agentsOverride;
    return agentsOverride ? narrowList(preset.agents, agentsOverride).list : preset.agents;
  };

  const allToolNames = (): string[] => {
    try {
      return (pi.getAllTools?.() ?? []).map((t: { name: string }) => t.name);
    } catch {
      return [];
    }
  };

  /**
   * Apply the role's tool allowlist. Called ONLY before a session's first
   * model request (session_start / empty-conversation switch) so the
   * restriction lands in the first system message — never a delta (D5).
   * Intersects with the currently active set so a launch-time `--tools`
   * narrowing is never widened back.
   */
  const applyRoleTools = (role: RoleId) => {
    if (typeof pi.setActiveTools !== "function") return;
    const active = pi.getActiveTools?.() ?? allToolNames();
    pi.setActiveTools(expandAllowlist(presetFor(role).tools, active));
    // Other extensions (and CLI --tools) may (re)activate tools after our
    // session_start; re-apply once in the first before_agent_start, which
    // still precedes the first system message.
    roleToolsRecheck = true;
  };

  /**
   * Name → SKILL.md path of every skill known to this session: captured from
   * systemPromptOptions (before filtering) plus pi's command registry
   * (`skill:<name>` entries), so it is complete even before the first turn.
   */
  const skillRegistry = (): Map<string, string> => {
    const map = new Map(knownSkills);
    try {
      for (const cmd of pi.getCommands?.() ?? []) {
        if (cmd.source !== "skill" || !cmd.sourceInfo?.path) continue;
        const name = cmd.name.startsWith("skill:") ? cmd.name.slice("skill:".length) : cmd.name;
        if (!map.has(name)) map.set(name, cmd.sourceInfo.path);
      }
    } catch {
      // getCommands unavailable (tests / older pi)
    }
    return map;
  };

  /** Name → path of every prompt template registered in this session. */
  const promptTemplates = (): Map<string, string> => {
    const map = new Map<string, string>();
    try {
      for (const cmd of pi.getCommands?.() ?? []) {
        if (cmd.source === "prompt" && cmd.sourceInfo?.path) map.set(cmd.name, cmd.sourceInfo.path);
      }
    } catch {
      // getCommands unavailable (tests / older pi)
    }
    return map;
  };

  const applyMode = (nextMode: PermissionMode, ctx: UiContext, origin: ModeOrigin = "shortcut") => {
    const wasPS = mode === "production-support";
    mode = nextMode;
    modeOrigin = origin;
    cache.clear();

    if (nextMode === "production-support" && !wasPS) {
      psInjectionPending = true;
      psEndedPending = false;
      ctx.ui.notify("Production support: investigation mode — mutations require approval", "info");
    } else if (wasPS && nextMode !== "production-support") {
      psEndedPending = true;
      psInjectionPending = false;
      ctx.ui.notify("Production support ended", "info");
    } else {
      ctx.ui.notify(`Permission mode: ${getModeMeta(mode).label}`, "info");
    }

    updateStatus(ctx);
  };

  pi.on("session_start", async (_event, ctx) => {
    const cwd = resolve(ctx.cwd ?? process.cwd());
    const loaded = await reloadState(cwd);
    cache.clear();
    psEndedPending = false;

    if (!isChild) {
      // Flags/config resolve the startup mode (no persistence across
      // restarts; D4 hard default bypassPermissions, defaultMode honored).
      if (pi.getFlag("dangerously-skip-permissions") === true) {
        mode = "bypassPermissions";
        modeOrigin = "flag";
      } else {
        const flagMode = pi.getFlag("permission-mode");
        if (typeof flagMode === "string" && flagMode) {
          if (isValidMode(flagMode)) {
            mode = flagMode;
            modeOrigin = "flag";
          } else {
            mode = normalizeMode(loaded.keys.defaultMode, DEFAULT_MODE);
            modeOrigin = loaded.keys.defaultMode && mode === loaded.keys.defaultMode ? "config" : "hard-default";
            ctx.ui.notify(
              `Unknown --permission-mode "${flagMode}" — using ${getModeMeta(mode).label}`,
              "warning",
            );
          }
        } else {
          mode = normalizeMode(loaded.keys.defaultMode, DEFAULT_MODE);
          modeOrigin = loaded.keys.defaultMode && mode === loaded.keys.defaultMode ? "config" : "hard-default";
        }
      }
    } else {
      // FS4 (D8): children resolve their mode once at startup — per-agent
      // override (children.agentModes config > agent-definition frontmatter
      // permissionMode) beats the inherited snapshot, which beats the
      // rules-on-bypass floor. Flags/defaultMode stay ignored in children.
      childMode = resolveChildMode({
        agentName: childAgentName,
        cwd,
        children: loaded.keys.children,
        inherited: inheritedMode,
        home,
        agentDir: getPiAgentDir(),
      });
    }

    // Role engine (I7/I11): a mode carrier written by a team-lead newSession
    // switch wins over flags/config; restrictions apply before the first
    // model request, so they land in the first system message.
    roleFramingPending = false;
    pendingRoleMessage = undefined;
    if (!isChild) {
      agentsOverride = parseAgentsFlag(pi.getFlag("permission-agents"));
      const carrier = readCarrier(ctx);
      // Deliver first-turn messages only to a fresh session (not on /reload or resume).
      let fresh = true;
      try {
        fresh = !hasModelTurns((ctx as any).sessionManager?.getBranch?.() ?? []);
      } catch {
        fresh = true;
      }
      if (carrier && isValidMode(carrier.mode)) {
        mode = carrier.mode;
        modeOrigin = "session";
      }
      if (isRoleMode(mode)) {
        rolePreviousMode = carrier?.previousMode && isValidMode(carrier.previousMode) ? carrier.previousMode : undefined;
        roleRestoreTools = carrier?.restoreTools;
        applyRoleTools(mode);
        if (fresh) {
          pendingRoleMessage = carrier?.handoff;
          roleFramingPending = !pendingRoleMessage;
        }
      } else {
        if (carrier?.restoreTools && typeof pi.setActiveTools === "function") pi.setActiveTools(carrier.restoreTools);
        rolePreviousMode = undefined;
        roleRestoreTools = undefined;
        if (fresh) pendingRoleMessage = carrier?.handoff;
      }
    }

    psInjectionPending = !isChild && mode === "production-support";
    if (!isChild) {
      // FS5: watch all six rule/config scopes + the MCP registry inputs;
      // changes mark the watcher dirty and apply from the next tool call.
      watcher.sync(watchedConfigFiles(cwd));
      updateStatus(ctx);
    }
  });

  pi.on("session_shutdown", async () => {
    watcher.stop();
  });

  /** Latest mode carrier in this session's entries (custom entry), if any. */
  function readCarrier(ctx: { sessionManager?: { getEntries?: () => unknown[] } }): ModeCarrier | undefined {
    let entries: unknown[] = [];
    try {
      entries = ctx.sessionManager?.getEntries?.() ?? [];
    } catch {
      return undefined;
    }
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i] as { type?: string; customType?: string; data?: unknown };
      if (e?.type === "custom" && e.customType === MODE_CARRIER_TYPE && e.data && typeof e.data === "object") {
        return e.data as ModeCarrier;
      }
    }
    return undefined;
  }

  /** One model call: the conversation → a compact handoff brief (I11). */
  const summarize = async (ctx: any, entries: unknown[]): Promise<string> => {
    const model = ctx.model;
    if (!model || !ctx.modelRegistry?.complete) throw new Error("no active model to summarize with");
    const transcript = transcriptForSummary(entries);
    const reply = await ctx.modelRegistry.complete(model, {
      systemPrompt: SUMMARY_SYSTEM_PROMPT,
      messages: [{ role: "user", content: [{ type: "text", text: transcript }], timestamp: Date.now() }],
    });
    const text = contentText(reply?.content).trim();
    if (!text) throw new Error(reply?.errorMessage ? String(reply.errorMessage) : "empty summary");
    return text;
  };

  /**
   * In-session role switch (team-lead entry/exit, I11): a clean newSession
   * seeded with a summary + mode carrier, so the new session's FIRST system
   * message carries the target tool set (cache-clean, D14). With no model
   * turn yet, apply in place instead (D7) — nothing is cached.
   */
  const switchSession = async (target: PermissionMode, ctx: any) => {
    let entries: unknown[] = [];
    try {
      entries = ctx.sessionManager?.getBranch?.() ?? [];
    } catch {
      entries = [];
    }
    const leavingRole = isRoleMode(mode);
    const restoreTools = leavingRole ? roleRestoreTools : pi.getActiveTools?.();

    if (!hasModelTurns(entries)) {
      const previous = mode;
      mode = target;
      modeOrigin = "command";
      cache.clear();
      if (isRoleMode(target)) {
        rolePreviousMode = leavingRole ? rolePreviousMode : previous;
        roleRestoreTools = restoreTools;
        applyRoleTools(target);
        roleFramingPending = true;
      } else {
        if (restoreTools && typeof pi.setActiveTools === "function") pi.setActiveTools(restoreTools);
        rolePreviousMode = undefined;
        roleRestoreTools = undefined;
        roleFramingPending = false;
        psInjectionPending = target === "production-support";
      }
      ctx.ui.notify(`Permission mode: ${getModeMeta(mode).label} (applied in place — no conversation yet)`, "info");
      updateStatus(ctx);
      return;
    }

    if (typeof ctx.newSession !== "function") {
      ctx.ui.notify("Switching into/out of a role needs a command context (run the command).", "warning");
      return;
    }

    ctx.ui.notify(`Summarizing the conversation for a fresh ${getModeMeta(target).label} session…`, "info");
    let summary: string;
    try {
      summary = await summarize(ctx, entries);
    } catch (err) {
      ctx.ui.notify(`Summary failed (${err instanceof Error ? err.message : String(err)}) — switch cancelled.`, "error");
      return;
    }

    const framing = isRoleMode(target) ? `${presetFor(target).framing}\n\n` : "";
    const carrier: ModeCarrier = {
      mode: target,
      previousMode: leavingRole ? rolePreviousMode : mode,
      restoreTools,
      handoff: `${framing}## Handoff summary (from the previous ${getModeMeta(mode).label} session)\n\n${summary}`,
    };
    const parentSession = ctx.sessionManager?.getSessionFile?.();

    await ctx.newSession({
      parentSession,
      // Only a (non-message) custom entry before the first request: the
      // handoff itself is delivered on the first turn (see pendingRoleMessage).
      setup: async (sm: any) => {
        sm.appendCustomEntry(MODE_CARRIER_TYPE, carrier);
      },
      withSession: async (next: any) => {
        next.ui?.notify?.(`${getModeMeta(target).label} session started — the handoff summary is delivered with your first message.`, "info");
      },
    });
  };

  /** Launch a pi session in a herdr pane that starts in `targetMode` (I12). */
  const launchSession = async (
    params: {
      mode: string;
      prompt?: string;
      cwd?: string;
      repo?: string;
      branch?: string;
      base?: string;
      tools?: string[];
      skills?: string[];
      prompts?: string[];
      agents?: string[];
    },
    cwd: string,
  ) => {
    const targetMode = params.mode;
    const allowed = isRoleMode(mode) ? presetFor(mode).launchModes : DEFAULT_LAUNCH_MODES;
    if (targetMode === "team-lead") throw new Error("team-lead is entered in-session (/team-lead), never launched.");
    if (!isValidMode(targetMode)) throw new Error(`Unknown mode "${targetMode}".`);
    if (!allowed.includes(targetMode)) {
      throw new Error(`Mode "${targetMode}" is not launchable from ${getModeMeta(mode).label} (launchModes: ${allowed.join(", ") || "none"}).`);
    }

    const notes: string[] = [];
    const tools = allToolNames();
    const templates = promptTemplates();
    let toolList: string[] | undefined;
    let skillNames: string[] | undefined;
    let promptNames: string[] | undefined;
    let agentList: string[] | undefined;

    if (isRoleMode(targetMode)) {
      const p = presetFor(targetMode);
      const t = narrowList(p.tools, params.tools);
      const s = narrowList(p.skills, params.skills);
      const pr = narrowList(p.prompts, params.prompts);
      const a = narrowList(p.agents, params.agents);
      for (const [kind, r] of [["tools", t], ["skills", s], ["prompts", pr], ["agents", a]] as const) {
        if (r.rejected.length) notes.push(`${kind} outside the ${targetMode} preset were dropped: ${r.rejected.join(", ")}`);
      }
      toolList = expandAllowlist(t.list, tools);
      skillNames = s.list;
      promptNames = pr.list;
      agentList = a.list;
    } else {
      if (params.tools) toolList = expandAllowlist(params.tools, tools);
      skillNames = params.skills;
      promptNames = params.prompts;
      agentList = params.agents;
    }

    const skills = skillRegistry();
    const skillPaths = skillNames?.flatMap((name) => {
      const path = skills.get(name);
      if (!path) notes.push(`skill "${name}" not found in this session — skipped`);
      return path ? [path] : [];
    });
    const promptPaths = promptNames?.flatMap((name) => {
      const path = templates.get(name);
      if (!path) notes.push(`prompt template "${name}" not found — skipped`);
      return path ? [path] : [];
    });

    const launchCwd = resolve(params.cwd ?? cwd);
    const name = sessionName(targetMode, params.branch, launchCwd);
    const briefFile = params.prompt ? writeBrief(name, launchCwd, params.prompt) : undefined;
    const command = buildLaunchCommand({
      mode: targetMode,
      name,
      tools: toolList,
      skillPaths,
      promptPaths,
      agents: agentList,
      agentDir: process.env.PI_CODING_AGENT_DIR,
      extensionPaths: selfLoadedViaFlag ? [SELF_PATH] : [],
      briefFile,
    });
    const exec = (command: string, args: string[], options?: { cwd?: string; timeout?: number }) =>
      pi.exec(command, args, options);
    const result = await launchInPane(exec, {
      cwd: launchCwd,
      repo: params.repo,
      branch: params.branch,
      base: params.base,
      command,
    });
    return { ...result, name, command, notes };
  };

  if (!isChild) {
    // FS5: pi 0.84.3 reserves shift+tab (app.thinking.cycle) and drops
    // extension bindings for it (RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS
    // — the FS4 startup warning). ctrl+shift+m is free in the builtin map;
    // mnemonic: "mode". See README "Keyboard shortcut".
    pi.registerShortcut("ctrl+shift+m", {
      description: `Cycle permission mode (${SHIFT_TAB_ORDER.map((id) => getModeMeta(id).label).join(" → ")})`,
      handler: async (ctx) => {
        // Leaving a role needs a command context (newSession) — stage it (D8).
        if (isRoleMode(mode)) {
          ctx.ui.setEditorText?.(`/${mode === "team-lead" ? "team-lead" : "permissions"}`);
          ctx.ui.notify(`${getModeMeta(mode).label} is a role: press Enter on the staged command to leave it.`, "info");
          return;
        }
        const idx = SHIFT_TAB_ORDER.indexOf(mode);
        applyMode(SHIFT_TAB_ORDER[(idx + 1) % SHIFT_TAB_ORDER.length]!, ctx);
      },
    });

    pi.registerCommand("team-lead", {
      description: "Enter/leave team-lead mode (fresh session seeded with a summary). Leave: /team-lead [mode]",
      handler: async (args, ctx) => {
        const arg = (Array.isArray(args) ? args.join(" ") : String(args ?? "")).trim();
        if (mode === "team-lead") {
          const target = arg && isValidMode(arg) && !isRoleMode(arg) ? arg : (rolePreviousMode && !isRoleMode(rolePreviousMode) ? rolePreviousMode : "default");
          await switchSession(target, ctx);
          return;
        }
        await switchSession("team-lead", ctx);
      },
    });

    pi.registerCommand("ideation", {
      description: "Open a new ideation session in a herdr pane (same cwd). Optional: /ideation <topic>",
      handler: async (args, ctx) => {
        const topic = (Array.isArray(args) ? args.join(" ") : String(args ?? "")).trim();
        try {
          const r = await launchSession(
            { mode: "ideation", prompt: topic || undefined },
            resolve(ctx.cwd ?? process.cwd()),
          );
          ctx.ui.notify(`Ideation session "${r.name}" opened in pane ${r.paneId}.${r.notes.length ? ` ${r.notes.join("; ")}` : ""}`, "info");
        } catch (err) {
          ctx.ui.notify(`Could not open ideation session: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      },
    });

    if (typeof pi.registerTool === "function") {
      pi.registerTool({
        name: "open_session",
        label: "Open Session",
        description:
          "Open a new pi session in a herdr pane that starts directly in a permission/role mode. With `branch`, first cuts (or reuses) a worktree via wt and opens it in herdr. " +
          "Role modes (ideation) get their tool/skill/prompt/agent allowlists as native launch flags; optional lists may only NARROW the preset. " +
          "`prompt` becomes the session's first message. Returns the pane id and session name — reach the session with intercom (list-cwd / send / ask).",
        promptSnippet: "open_session: launch a pi session in a herdr pane in a given mode (optionally in a new worktree)",
        parameters: {
          type: "object",
          properties: {
            mode: { type: "string", description: "Mode the session starts in: default | acceptEdits | production-support | ideation | bypassPermissions (subject to launchModes)" },
            prompt: { type: "string", description: "Brief delivered as the session's first message" },
            cwd: { type: "string", description: "Launch directory when no branch is given (default: current cwd)" },
            repo: { type: "string", description: "Repo root for worktree creation (default: cwd)" },
            branch: { type: "string", description: "Branch to cut/reuse a worktree for (<type>/<kebab>)" },
            base: { type: "string", description: "Base ref for a new branch" },
            tools: { type: "array", items: { type: "string" }, description: "Narrow the tool allowlist" },
            skills: { type: "array", items: { type: "string" }, description: "Narrow the skill allowlist (names)" },
            prompts: { type: "array", items: { type: "string" }, description: "Narrow the prompt-template allowlist (names)" },
            agents: { type: "array", items: { type: "string" }, description: "Narrow the subagent allowlist" },
          },
          required: ["mode"],
          additionalProperties: false,
        } as never,
        async execute(_id: string, params: any, _signal: unknown, _onUpdate: unknown, ctx: any) {
          const r = await launchSession(params, resolve(ctx?.cwd ?? process.cwd()));
          const lines = [
            `Opened ${params.mode} session "${r.name}" in herdr pane ${r.paneId}.`,
            `cwd: ${r.cwd}${r.worktree ? ` (worktree for ${params.branch})` : ""}`,
            `Reach it via intercom: list-cwd "${r.cwd}" → send/ask to "${r.name}".`,
            ...r.notes.map((n) => `note: ${n}`),
          ];
          return {
            content: [{ type: "text" as const, text: lines.join("\n") }],
            details: { paneId: r.paneId, name: r.name, cwd: r.cwd, worktree: r.worktree ?? null, command: r.command },
          };
        },
      } as never);
    }

    pi.registerCommand("permissions", {
      description: "Select permission mode / view permission diagnostics",
      handler: async (_args, ctx) => {
        if (!ctx.hasUI) {
          ctx.ui.notify("/permissions requires interactive UI", "warning");
          return;
        }

        const options = [
          ...BUILT_IN_MODES.map((m) => `${m.label} — ${m.description}`),
          "🩺 Diagnostics (mode · rules · issues · children · hot-reload)",
        ];
        const selected = await ctx.ui.select("Select permission mode  (cycle: ctrl+shift+m)", options);
        const idx = selected ? options.indexOf(selected) : -1;
        if (idx >= 0 && idx < BUILT_IN_MODES.length) {
          const picked = BUILT_IN_MODES[idx]!.id;
          if (picked === "ideation") {
            try {
              const r = await launchSession({ mode: "ideation" }, resolve(ctx.cwd ?? process.cwd()));
              ctx.ui.notify(`Ideation session "${r.name}" opened in pane ${r.paneId}.`, "info");
            } catch (err) {
              ctx.ui.notify(`Could not open ideation session: ${err instanceof Error ? err.message : String(err)}`, "error");
            }
            return;
          }
          // Entering or leaving team-lead switches sessions (I11); in-place modes stay in place.
          if (picked === "team-lead" || mode === "team-lead") {
            if (picked !== mode) await switchSession(picked, ctx);
            return;
          }
          applyMode(picked, ctx, "picker");
          return;
        }
        if (selected && idx >= BUILT_IN_MODES.length) {
          await showDiagnostics(ctx);
        }
      },
    });
  }

  /** FS5 diagnostics view: paged ui.select navigation (esc = back). */
  const showDiagnostics = async (ctx: UiContext) => {
    const sections = diagnosticsSections(diagnosticsState());
    for (;;) {
      const sectionTitles = ["📄 All", ...sections.map((s) => s.title)];
      const choice = await ctx.ui.select("Permission diagnostics  (esc = close)", sectionTitles);
      if (!choice) return; // esc / cancel
      const lines = choice === "📄 All" ? renderAll(diagnosticsState()) : (sections.find((s) => s.title === choice)?.lines ?? []);
      // Each line becomes an inert option — selection falls through to the
      // section picker; esc anywhere exits the view.
      await ctx.ui.select(`${choice}  (esc = back)`, lines.length > 0 ? lines : ["(empty)"]);
    }
  };

  const diagnosticsState = (): DiagnosticsState => ({
    mode,
    modeOrigin,
    rules: lastLoaded?.rules ?? rules,
    issues: lastLoaded?.issues ?? [],
    sources: lastLoaded?.sources ?? [],
    childrenKeys,
    watchedDirs: watcher.watchedDirs,
    reloadPending: watcher.isDirty(),
    loadedAt: lastLoadTime,
  });

  /** Custom-message shape shared by both delivery paths (pi sendMessage Pick). */
  type PsFramingMessage = { customType: string; content: string; display: true };

  /**
   * One-shot consumer for the pending production-support entry/exit framing.
   * `before_agent_start` covers runs started through AgentSession.prompt()
   * (pi-core consumes the returned custom message only there). Intercom idle
   * delivery bypasses prompt() entirely (sendCustomMessage with triggerTurn →
   * _runAgentPrompt directly), so `turn_start` (turnIndex 0) delivers the same
   * message via pi.sendMessage — it steers into the already-running loop. One
   * shared consumer clears the flag, so whichever path fires first wins and
   * the two can never double-inject.
   */
  const takePendingPsMessage = (): PsFramingMessage | undefined => {
    if (psInjectionPending) {
      psInjectionPending = false;
      return {
        customType: "production-support-context",
        content: PRODUCTION_SUPPORT_MESSAGE,
        display: true,
      };
    }

    if (psEndedPending) {
      psEndedPending = false;
      return {
        customType: "production-support-ended-context",
        content: PRODUCTION_SUPPORT_ENDED_MESSAGE,
        display: true,
      };
    }

    return undefined;
  };

  /** Role framing (one-shot) — first turn of a role session not seeded by a carrier. */
  const takePendingRoleMessage = (): PsFramingMessage | undefined => {
    if (pendingRoleMessage) {
      const content = pendingRoleMessage;
      pendingRoleMessage = undefined;
      roleFramingPending = false;
      return { customType: "pi-permissions-handoff", content, display: true };
    }
    if (!roleFramingPending || !isRoleMode(mode)) return undefined;
    roleFramingPending = false;
    return { customType: `${mode}-context`, content: presetFor(mode).framing, display: true };
  };

  pi.on("before_agent_start", async (event: any) => {
    if (roleToolsRecheck) {
      roleToolsRecheck = false;
      if (!isChild && isRoleMode(mode)) applyRoleTools(mode);
      roleToolsRecheck = false;
    }
    // Capture every skill (name → path) BEFORE filtering: the launch tool
    // resolves names from this registry, the read gate blocks hidden SKILL.md.
    const skills = event?.systemPromptOptions?.skills;
    if (Array.isArray(skills)) {
      for (const s of skills) if (s?.name && s?.filePath) knownSkills.set(s.name, s.filePath);
      const preset = !isChild ? activePreset() : undefined;
      if (preset) {
        // Structured mutation, never a string rewrite (D3). Identical every
        // turn, so after the first request it produces no prompt delta.
        event.systemPromptOptions.skills = skills.filter((s: { name: string }) => matchesAllowlist(s.name, preset.skills));
      }
    }
    const message = takePendingRoleMessage() ?? takePendingPsMessage();
    return message ? { message } : undefined;
  });

  // Role input gate (I3/I4 fallback): block /skill:<hidden> and non-allowlisted prompt templates.
  pi.on("input", async (event: any, ctx: any) => {
    const preset = !isChild ? activePreset() : undefined;
    if (!preset) return undefined;
    const text = typeof event?.text === "string" ? event.text.trim() : "";
    if (!text.startsWith("/")) return undefined;
    const token = text.slice(1).split(/\s+/)[0] ?? "";
    if (token.startsWith("skill:")) {
      const name = token.slice("skill:".length);
      if (!matchesAllowlist(name, preset.skills)) {
        ctx?.ui?.notify?.(`Skill "${name}" is not available in ${getModeMeta(mode).label} mode.`, "warning");
        return { action: "handled" };
      }
      return undefined;
    }
    if (promptTemplates().has(token) && !matchesAllowlist(token, preset.prompts)) {
      ctx?.ui?.notify?.(`Prompt template "/${token}" is not available in ${getModeMeta(mode).label} mode.`, "warning");
      return { action: "handled" };
    }
    return undefined;
  });

  /**
   * Role / agents gate for the parent session: non-allowlisted tools (defense
   * in depth — they should already be inactive), subagent spawns outside the
   * agents allowlist, and reads of hidden skills' SKILL.md files.
   */
  const roleGate = (toolName: string, target: CanonicalTarget): string | undefined => {
    const preset = activePreset();
    if (preset && !matchesAllowlist(toolName, preset.tools)) {
      return `Tool "${toolName}" is not available in ${getModeMeta(mode).label} mode.`;
    }
    const agents = effectiveAgents();
    if (agents && target.family === "agent") {
      if (!target.agent || !matchesAllowlist(target.agent, agents)) {
        return agents.length === 0
          ? `${getModeMeta(mode).label} mode spawns no subagents${mode === "team-lead" ? " — open a pane session with open_session instead" : ""}.`
          : `Subagent "${target.agent ?? "?"}" is not allowed here (allowed: ${agents.join(", ")}).`;
      }
    }
    if (preset && target.tool === "Read" && target.path) {
      const readPath = resolve(target.path);
      for (const [name, path] of skillRegistry()) {
        if (resolve(path) === readPath && !matchesAllowlist(name, preset.skills)) {
          return `Skill "${name}" is not available in ${getModeMeta(mode).label} mode.`;
        }
      }
    }
    return undefined;
  };

  pi.on("turn_start", async (event) => {
    if (isChild || event.turnIndex !== 0) return;
    const message = takePendingRoleMessage() ?? takePendingPsMessage();
    if (message) pi.sendMessage(message);
  });

  const denyReason = (verdict: EvalResult): string =>
    `Denied by rule ${verdict.matchedRule?.spec ?? "?"}${verdict.source ? ` (from ${verdict.source})` : ""}.`;

  const isFreeTarget = (target: CanonicalTarget): boolean =>
    target.tool === "Read" || FREE_PI_TOOLS.has(target.piTool);

  const matchesReadOnlyBash = (command: string): boolean =>
    readOnlyBash.some((entry) => {
      const wrapped = entry.match(/^Bash\(([\s\S]*)\)$/i);
      return matchBashRule((wrapped ? wrapped[1] : entry).trim(), command);
    });

  /** The FS3 ask decision point — session cache, dialog, persistence. */
  const askDecision = async (
    target: CanonicalTarget,
    matchedRule: ParsedRule | undefined,
    ctx: UiContext,
  ) => {
    const result = await resolveAsk({
      target,
      matchedRule,
      ctx,
      mode,
      cache,
      home,
      onPersist: (spec, file) => {
        // Add the persisted rule to the live set so it takes effect from the
        // next call without a restart (session cache covers this key now).
        const parsed = parseRuleSpec(spec, "allow", { home, anchorDir: ctx.cwd ?? process.cwd(), cwd: ctx.cwd ?? process.cwd() });
        if (parsed.ok) rules.push({ ...parsed.rule, sources: [file] });
      },
    });
    return result.allow ? undefined : { block: true as const, reason: result.reason };
  };

  /**
   * FS4 Agent(name) spawn support: after a `subagent` call is allowed, merge
   * the child's resolved mode snapshot into input.extensionBindings under our
   * namespace (config agentModes > agent frontmatter permissionMode > the
   * spawning session's CURRENT effective mode — the D8 snapshot). Non-agent
   * calls pass through untouched. Best-effort: a frozen input never breaks
   * the spawn itself. R3 (review): children propagate their OWN effective
   * mode (`inherited` param) so grandchildren inherit through the chain —
   * previously children never injected, handing the grandchild a model-written
   * (or absent) binding and the fail-open bypass floor.
   */
  const allowAgentSpawn = (
    input: Record<string, unknown> | undefined,
    target: CanonicalTarget,
    cwd: string,
    inherited: PermissionMode = mode,
  ) => {
    if (target.family !== "agent") return;
    const childSpawnMode = resolveChildMode({
      agentName: target.agent,
      cwd,
      children: childrenKeys,
      inherited,
      home,
      agentDir: getPiAgentDir(),
    });
    injectModeBinding(input, childSpawnMode);
  };

  pi.on("tool_call", async (event, ctx) => {
    const cwd = resolve(ctx.cwd ?? process.cwd());
    if (!rulesLoaded) await reloadState(cwd); // defensive: call before session_start

    // FS5 hot-reload: a watched rule/config/registry file changed since the
    // last call — re-read everything (also rebuilds the MCP registry), clear
    // the session ask-cache (a removed rule must not keep honoring old
    // approvals), re-sync watchers (picks up directories created since the
    // last sync), and refresh the status-bar rule counts.
    if (!isChild && watcher.isDirty()) {
      watcher.clearDirty();
      await reloadState(cwd);
      cache.clear();
      watcher.sync(watchedConfigFiles(cwd));
      updateStatus(ctx);
    }

    const target = canonicalize(event.toolName, event.input, { cwd, home, registry });

    if (isChild) {
      // FS4 child baseline: the inherited (or overridden) mode's baseline
      // applies verbatim; every decision that would prompt in the parent
      // fail-closes with a surface-to-parent reason (children have no TUI).
      const verdict = evaluate(rules, target, {
        ...evaluateOpts,
        ignoreAllow: childMode === "production-support",
      });
      if (verdict.action === "deny") {
        return { block: true as const, reason: verdict.safetyReason ?? denyReason(verdict) };
      }
      if (verdict.action === "ask") {
        return { block: true as const, reason: childAskReason(target, verdict.matchedRule, childMode) };
      }
      if (verdict.action === "allow") {
        allowAgentSpawn(event.input, target, cwd, childMode);
        return;
      }

      // No rule matched — the child mode's baseline decides. R3: every allow
      // exit injects the child's effective mode so grandchildren inherit.
      if (childMode === "bypassPermissions") {
        allowAgentSpawn(event.input, target, cwd, childMode);
        return;
      }
      if (childMode === "acceptEdits" && (target.tool === "Edit" || target.tool === "Write")) {
        allowAgentSpawn(event.input, target, cwd, childMode);
        return;
      }
      if (isFreeTarget(target)) {
        allowAgentSpawn(event.input, target, cwd, childMode);
        return;
      }
      if (childMode === "production-support" && target.family === "bash" && matchesReadOnlyBash(target.command ?? "")) {
        allowAgentSpawn(event.input, target, cwd, childMode);
        return;
      }
      return { block: true as const, reason: childModeReason(target, childMode) };
    }

    // Role engine gate (hard deny, before rules): role tool allowlist,
    // subagent allowlist (role preset / --permission-agents), hidden SKILL.md.
    const roleDenied = roleGate(event.toolName, target);
    if (roleDenied) return { block: true as const, reason: roleDenied };

    const verdict = evaluate(rules, target, {
      ...evaluateOpts,
      ignoreAllow: mode === "production-support",
    });

    if (verdict.action === "deny") {
      return { block: true as const, reason: verdict.safetyReason ?? denyReason(verdict) };
    }
    if (verdict.action === "ask") {
      const asked = await askDecision(target, verdict.matchedRule, ctx);
      if (!asked) allowAgentSpawn(event.input, target, cwd);
      return asked;
    }
    if (verdict.action === "allow") {
      allowAgentSpawn(event.input, target, cwd);
      return;
    }

    // No rule matched — the mode baseline decides.
    if (mode === "bypassPermissions") {
      allowAgentSpawn(event.input, target, cwd);
      return;
    }
    if (mode === "acceptEdits" && (target.tool === "Edit" || target.tool === "Write")) {
      allowAgentSpawn(event.input, target, cwd);
      return;
    }
    if (isFreeTarget(target)) {
      allowAgentSpawn(event.input, target, cwd);
      return;
    }
    if (mode === "production-support" && target.family === "bash" && matchesReadOnlyBash(target.command ?? "")) {
      allowAgentSpawn(event.input, target, cwd);
      return;
    }
    const asked = await askDecision(target, undefined, ctx);
    if (!asked) allowAgentSpawn(event.input, target, cwd);
    return asked;
  });
}
