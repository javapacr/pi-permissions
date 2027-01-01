/**
 * pi-permissions — Claude-Code-parity permission engine for pi.
 *
 * #23: spawn coverage for tasks, chain and workflows lives in spawn.ts.
 * FS4: pi-subagents enforcement — child mode inheritance (D8 snapshot via
 * input.extensionBindings → PI_SUBAGENT_EXTENSION_BINDINGS, Step-0-verified),
 * per-agent permissionMode overrides, Agent(name) spawn gating in the parent,
 * and the mode-aware child baseline (prompt decisions fail closed with a
 * surface-to-parent reason). FS2+FS3: modes engine + ask UX. Skeleton pieces (flags, Shift+Tab cycling,
 * /permissions dialog, status bar) ported from @zackify/pi-claude-permissions
 * v1.0.6 (MIT, © 2026 Zach — see NOTICE); enforcement is the FS1 rule engine
 * (canonicalize → evaluate) composed with the 3-mode baselines, the always-on
 * safety floor, and the single ask dialog:
 *
 *   canonicalize → safety floor → deny → ask → mode baseline → allow
 *
 * Invariant (D7 + backlog FS2): deny > ask > mode baseline > allow. Ask
 * prompts even in bypass. Allow rules are consulted only where they change
 * the outcome (default mode; acceptEdits for non-edit tools).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { CanonicalTarget, EvalResult, McpRegistry, ParsedRule } from "./types.ts";
import {
  DEFAULT_MODE,
  REMOVED_MODE,
  REMOVED_MODE_FALLBACK,
  REMOVED_MODE_MESSAGE,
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
import { expandHome, makeSafetyFloor } from "./safety.ts";
import { AskCache, resolveAsk, type RiskLists } from "./ask.ts";
import { BUNDLED_DEFAULTS_FILE } from "./defaults.ts";
import {
  CHILD_AGENT_ENV,
  childAskReason,
  childModeReason,
  agentDefinition,
  configAgentModes,
  injectModeBinding,
  readInheritedMode,
  resolveChildMode,
  strictestMode,
  strictestModes,
} from "./child.ts";
import {
  LAUNCH_TOOL,
  SPAWN_POLICY_ENV,
  WORKFLOW_TOOL,
  activeAgentName,
  batchAgents,
  clearSpawnPolicy,
  foregroundReason,
  handedPolicy,
  mentionsActiveAgent,
  namedAgentRule,
  publishSpawnPolicy,
  readSpawnPolicy,
  runsForeground,
  spawnTargets,
  unseenAgentsReason,
  type SpawnPolicy,
} from "./spawn.ts";
import { parseRuleSpec } from "./rules/parse.ts";

type SpawnRecord = { agentName: string; cwd: string };
/** Session entry holding one SpawnRecord. */
const SPAWNED_ENTRY = "pi-permissions/spawned";

type UiContext = {
  sessionManager?: { getSessionId(): string; getEntries(): readonly object[] };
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
  pi.registerFlag("permission-mode", {
    description: "Permission mode (default, acceptEdits, bypassPermissions)",
    type: "string",
    default: "",
  });
  pi.registerFlag("dangerously-skip-permissions", {
    description: "Bypass permission prompts (deny/ask rules and the safety floor still apply)",
    type: "boolean",
    default: false,
  });

  const home = homedir();
  // A foreground child that loads this extension itself is found at session_start:
  // it runs in the parent's process, without the env marker.
  let isChild = process.env.PI_SUBAGENT_CHILD === "1";

  // FS4 child-side inheritance inputs, read once at load (snapshot at child
  // startup — never live-tracked): the parent's binding on this spawn, which a
  // workflow script can also write, and the parent's spawn policy, which it
  // cannot. The stricter one counts.
  const spawnPolicy = readSpawnPolicy();
  const handed = handedPolicy(spawnPolicy);
  const inheritedMode = strictestMode(readInheritedMode(), handed?.mode);
  // Strict until session_start: pi-subagents can auto-resume a workflow before our handler has run.
  if (!isChild && spawnPolicy?.pid !== process.pid) publishSpawnPolicy({ mode: "default", agentModes: {} });
  let childAgentName = process.env[CHILD_AGENT_ENV]?.trim() || undefined;
  let childMode: PermissionMode = "bypassPermissions"; // floor until resolved
  let childModeWarning: string | undefined; // children have no UI: added to block reasons

  // Session state — loaded at session_start (lazy fallback in tool_call);
  // FS5 hot-reload re-loads on the next tool call after any watched
  // rule/config/registry file changes (children run without a watcher —
  // per-spawn processes read fresh state at startup, mode snapshot fixed).
  let rules: ParsedRule[] = [];
  let rulesLoaded = false;
  let lastLoaded: LoadedConfig | undefined;
  let registry: McpRegistry | undefined;
  let evaluateOpts: EvaluateOptions = {};
  let dangerLists: RiskLists = { blockPatterns: [], dangerLabels: [] };
  let childrenKeys: Record<string, unknown> | undefined;
  const watcher = new ConfigWatcher(deps.watchFn);
  let lastLoadTime = new Date(0).toISOString();

  let mode: PermissionMode = DEFAULT_MODE;
  let modeOrigin: ModeOrigin = "hard-default";
  const cache = new AskCache();
  /** Children of an approved `tasks` call, by agent and task: their launch offers don't prompt again. */
  const approvedLaunches = new Map<string, number>();
  const launchKey = (agent: unknown, task: unknown) => JSON.stringify([agent, task]);

  const reloadState = async (cwd: string) => {
    const loaded = await loadRules({ cwd });
    rules = loaded.rules;
    rulesLoaded = true;
    lastLoaded = loaded;
    lastLoadTime = new Date().toISOString();
    registry = buildDefaultMcpRegistry(cwd);
    const protectedPaths = [
      ...new Set(
        loaded.floor.protectedPaths.map((path) => expandHome(path, home)),
      ),
    ];
    const selfProtected = loaded.useDefaults.rules || loaded.useDefaults.floor;
    evaluateOpts = {
      checkSafety: makeSafetyFloor({
        home,
        cwd,
        protectedPaths,
        blockPatterns: loaded.floor.blockPatterns,
        criticalDeletePaths: loaded.floor.criticalDeletePaths,
        ...(selfProtected ? { selfProtectedFile: BUNDLED_DEFAULTS_FILE } : {}),
      }),
    };
    dangerLists = { blockPatterns: loaded.floor.blockPatterns, dangerLabels: loaded.floor.dangerLabels };
    childrenKeys = loaded.keys.children;
    return loaded;
  };

  /**
   * Agents this session started, for children that see other files than it
   * does. Every session records its own starts only, in its session file too:
   * after a restart it can resume a child without naming the agent.
   */
  const spawned = new Map<string, SpawnRecord>();
  const addSpawn = (record: SpawnRecord): boolean => {
    const key = JSON.stringify([record.agentName, record.cwd]);
    if (spawned.has(key)) return false;
    spawned.set(key, record);
    return true;
  };
  const restoreSpawned = (ctx: UiContext) => {
    for (const entry of ctx.sessionManager?.getEntries() ?? []) {
      const { customType, data } = entry as { customType?: unknown; data?: Partial<SpawnRecord & { sessionId: string }> | null };
      // A forked session file also holds the entries of the session it came from.
      if (customType !== SPAWNED_ENTRY || data?.sessionId !== ctx.sessionManager?.getSessionId()) continue;
      if (typeof data?.agentName === "string" && typeof data.cwd === "string") addSpawn({ agentName: data.agentName, cwd: data.cwd });
    }
  };
  /**
   * Their modes by full name, looked up again each time, so an edited agent file
   * counts from the next start. One name can mean different agents in different
   * directories: the strictest mode counts. A missing directory (a removed
   * worktree) counts only when it is the agent's only one.
   */
  const recordedModes = () => {
    const modesOf = (records: SpawnRecord[]) => strictestModes(...records.map(({ agentName, cwd }) => {
      const agent = agentInput(agentName, cwd);
      return { [agentDefinition(agent)?.names[0] ?? agentName]: resolveChildMode(agent) };
    }));
    const records = [...spawned.values()];
    return { ...modesOf(records.filter(({ cwd }) => !existsSync(cwd))), ...modesOf(records.filter(({ cwd }) => existsSync(cwd))) };
  };
  const publishParentPolicy = () => {
    publishSpawnPolicy({ mode, agentModes: configAgentModes(childrenKeys), spawnedModes: recordedModes() });
  };
  /**
   * FS4 (D8): a child's own per-agent mode beats the inherited snapshot, which
   * beats the rules-on-bypass floor; flags and defaultMode stay ignored. A child
   * whose agent is unknown might be any agent, so it takes the strictest mode
   * configured for one.
   */
  const setChildMode = (cwd: string) => {
    childModeWarning = undefined;
    const pins = Object.values(strictestModes(configAgentModes(childrenKeys), handed?.agentModes, handed?.spawnedModes));
    childMode = resolveChildMode({
      agentName: childAgentName,
      fullNameOnly: true,
      cwd,
      children: childrenKeys,
      policyModes: handed?.agentModes,
      recorded: childAgentName && Object.hasOwn(handed?.spawnedModes ?? {}, childAgentName) ? handed?.spawnedModes?.[childAgentName] : undefined,
      parentMode: handed?.mode,
      inherited: childAgentName ? inheritedMode : strictestMode(inheritedMode, ...pins),
      home,
      agentDir: getPiAgentDir(),
      onRemoved: (warning) => {
        childModeWarning = warning;
      },
    });
  };

  /**
   * Hand this child's mode to its own children. Children sharing one process
   * (siblings in a runner, or a foreground child and its parent) share this
   * variable too: once another one has published, everything is held to the
   * strictest mode among them.
   */
  let published: string | undefined;
  let foreign: SpawnPolicy | undefined;
  const publishChildPolicy = () => {
    const current = readSpawnPolicy();
    if (current?.pid === process.pid && process.env[SPAWN_POLICY_ENV] !== published) foreign = current;
    const shared = strictestMode(childMode, foreign?.mode)!;
    const capped = (modes: Record<string, PermissionMode>) =>
      Object.fromEntries(Object.entries(modes).map(([name, each]) => [name, strictestMode(each, shared)!]));
    const agentModes = strictestModes(configAgentModes(childrenKeys), handed?.agentModes, foreign?.agentModes);
    const recorded = strictestModes(recordedModes(), foreign?.spawnedModes);
    publishSpawnPolicy({
      mode: shared,
      agentModes: foreign ? capped(agentModes) : agentModes,
      spawnedModes: foreign ? capped(recorded) : recorded,
      upstream: handed ?? null,
    });
    published = process.env[SPAWN_POLICY_ENV];
  };

  /** Warnings shown this session; each shows once (hot-reloads and spawns repeat them). */
  const warned = new Set<string>();
  const warnOnce = (text: string, ctx: UiContext) => {
    if (warned.has(text)) return;
    warned.add(text);
    ctx.ui.notify(text, "warning");
  };
  const notifyWarnings = (ctx: UiContext) => {
    for (const issue of lastLoaded?.issues ?? []) {
      if (!issue.warn) continue;
      const text = `${issue.spec}: ${issue.message}`;
      warnOnce(`${text} (${issue.file ?? "unknown file"})`, ctx);
      warned.add(text); // a spawn reports the same entry without its file
    }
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

  const applyMode = (nextMode: PermissionMode, ctx: UiContext, origin: ModeOrigin = "shortcut") => {
    mode = nextMode;
    modeOrigin = origin;
    cache.clear();
    approvedLaunches.clear();
    publishParentPolicy();

    ctx.ui.notify(`Permission mode: ${getModeMeta(mode).label}`, "info");
    updateStatus(ctx);
  };

  pi.on("session_start", async (_event, ctx) => {
    const cwd = resolve(ctx.cwd ?? process.cwd());
    const loaded = await reloadState(cwd);
    cache.clear();
    restoreSpawned(ctx);

    if (!isChild && spawnPolicy?.pid === process.pid && mentionsActiveAgent(ctx.getSystemPrompt?.())) isChild = true;
    if (!isChild) {
      // Flags/config resolve the startup mode (no persistence across
      // restarts; D4 hard default bypassPermissions, defaultMode honored).
      if (pi.getFlag("dangerously-skip-permissions") === true) {
        mode = "bypassPermissions";
        modeOrigin = "flag";
      } else {
        const flagMode = pi.getFlag("permission-mode");
        if (typeof flagMode === "string" && flagMode) {
          if (flagMode === REMOVED_MODE) {
            mode = REMOVED_MODE_FALLBACK;
            modeOrigin = "flag";
            ctx.ui.notify(`--permission-mode: ${REMOVED_MODE_MESSAGE}`, "warning");
          } else if (isValidMode(flagMode)) {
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
      setChildMode(cwd);
    }

    if (!isChild) {
      // FS5: watch the three pi rule/config scopes + the MCP registry inputs;
      // changes mark the watcher dirty and apply from the next tool call.
      watcher.sync(watchedConfigFiles(cwd));
      warned.clear();
      notifyWarnings(ctx);
      updateStatus(ctx);
      publishParentPolicy();
    }
  });

  // The agent's name comes with the prompt, so this runs before any tool call.
  pi.on("before_agent_start", async (event, ctx) => {
    if (!isChild) return;
    childAgentName = activeAgentName(event.systemPromptOptions) ?? childAgentName;
    setChildMode(resolve(ctx.cwd ?? process.cwd()));
    publishChildPolicy();
  });

  pi.on("session_shutdown", async () => {
    watcher.stop();
    if (!isChild) clearSpawnPolicy();
  });

  if (!isChild) {
    // FS5: pi 0.84.3 reserves shift+tab (app.thinking.cycle) and drops
    // extension bindings for it (RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS
    // — the FS4 startup warning). ctrl+shift+m is free in the builtin map;
    // mnemonic: "mode". See README "Keyboard shortcut".
    pi.registerShortcut("ctrl+shift+m", {
      description: `Cycle permission mode (${SHIFT_TAB_ORDER.map((id) => getModeMeta(id).label).join(" → ")})`,
      handler: async (ctx) => {
        const idx = SHIFT_TAB_ORDER.indexOf(mode);
        applyMode(SHIFT_TAB_ORDER[(idx + 1) % SHIFT_TAB_ORDER.length]!, ctx);
      },
    });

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
          applyMode(BUILT_IN_MODES[idx]!.id, ctx, "picker");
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

  const denyReason = (verdict: EvalResult): string =>
    `Denied by rule ${verdict.matchedRule?.spec ?? "?"}${verdict.source ? ` (from ${verdict.source})` : ""}.`;

  const isFreeTarget = (target: CanonicalTarget): boolean =>
    target.tool === "Read" || FREE_PI_TOOLS.has(target.piTool);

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
      riskLists: dangerLists,
      onPersist: (spec, file) => {
        // Add the persisted rule to the live set so it takes effect from the
        // next call without a restart (session cache covers this key now).
        const parsed = parseRuleSpec(spec, "allow", { home, anchorDir: ctx.cwd ?? process.cwd(), cwd: ctx.cwd ?? process.cwd() });
        if (parsed.ok) rules.push({ ...parsed.rule, sources: [file] });
      },
    });
    return result.allow ? undefined : { block: true as const, reason: result.reason };
  };

  /** Resolver input for an agent this session starts; a child also applies the modes it was handed. */
  const agentInput = (agentName: string | undefined, cwd: string) => ({
    agentName,
    cwd,
    children: childrenKeys,
    ...(isChild && handed ? { policyModes: handed.agentModes } : {}),
    inherited: isChild ? childMode : mode,
    home,
    agentDir: getPiAgentDir(),
  });
  /** pi-subagents looks the agent up in the child's own directory. */
  const spawnCwd = (cwd: string, own: unknown) => (typeof own === "string" ? resolve(cwd, own) : cwd);

  /** Whether each workflow child will come back as a `subagent_launch` call; never inside a child. */
  const launchesOffered = () => !isChild && (pi.getAllTools?.() ?? []).some((tool) => tool.name === LAUNCH_TOOL);

  /**
   * FS4/#23 spawn gate, run before any prompt: refuse a spawn whose mode or
   * Agent(name) rules cannot reach the child, and record the per-agent modes of
   * the ones that go ahead.
   */
  const checkSpawn = (
    toolName: string,
    input: Record<string, unknown> | undefined,
    targets: CanonicalTarget[],
    cwd: string,
    ctx: UiContext,
  ): string | undefined => {
    if (toolName !== WORKFLOW_TOOL && !targets.some((target) => target.family === "agent")) return undefined;
    const offered = launchesOffered();
    const resumed = toolName === LAUNCH_TOOL && typeof input?.resume === "string";
    if ((toolName === WORKFLOW_TOOL && !offered) || (resumed && !input?.agent)) {
      const rule = namedAgentRule(rules);
      if (rule) return unseenAgentsReason(rule);
    }
    if (toolName === WORKFLOW_TOOL) return undefined;

    // The children of a batch take no `async` from the call; where they are offered, the offer decides.
    const batch = toolName === "subagent" ? batchAgents(input) : [];
    const spawns = batch.length > 0
      ? batch.map(({ agent, cwd: own }) => ({ agent, cwd: own ?? input?.cwd, async: undefined }))
      : [{ agent: targets[0]!.agent, cwd: input?.cwd, async: input?.async }];
    for (const spawn of spawns) {
      const agent = agentInput(spawn.agent, spawnCwd(cwd, spawn.cwd));
      const childSpawnMode = resolveChildMode({ ...agent, onRemoved: (warning) => warnOnce(warning, ctx) });
      if (spawn.agent && addSpawn({ agentName: spawn.agent, cwd: agent.cwd })) {
        pi.appendEntry?.(SPAWNED_ENTRY, { agentName: spawn.agent, cwd: agent.cwd, sessionId: ctx.sessionManager?.getSessionId() });
      }
      // A resumed child always runs in the background.
      if (childSpawnMode === "bypassPermissions" || resumed || (batch.length > 0 && offered)) continue;
      if (runsForeground(spawn.async, agent, agent.agentDir, !isChild)) {
        return foregroundReason(targets.find((target) => target.agent === spawn.agent) ?? targets[0]!, getModeMeta(childSpawnMode).label);
      }
    }
    if (isChild) publishChildPolicy();
    else publishParentPolicy();
    return undefined;
  };

  /**
   * FS4 Agent(name) spawn support: after a `subagent` call is allowed, merge
   * the child's resolved mode snapshot into input.extensionBindings under our
   * namespace (config agentModes > agent frontmatter permissionMode > the
   * spawning session's CURRENT effective mode — the D8 snapshot; a child's own
   * childMode, so grandchildren inherit through the chain). A batch carries the
   * inherited mode only: its children apply their own agent's mode themselves.
   * Best-effort: a frozen input never breaks the spawn itself. Workflows get no
   * binding (pi-subagents refuses one on a workflow that resumes a child); the
   * spawn policy covers them.
   */
  const allowAgentSpawn = (input: Record<string, unknown> | undefined, target: CanonicalTarget, cwd: string, ctx: UiContext) => {
    if (target.piTool !== "subagent") return;
    const batch = batchAgents(input);
    injectModeBinding(input, resolveChildMode({
      ...agentInput(batch.length > 0 ? undefined : target.agent, spawnCwd(cwd, input?.cwd)),
      onRemoved: (warning) => warnOnce(warning, ctx),
    }));
    if (!launchesOffered()) return;
    for (const { agent, task } of batch) {
      const key = launchKey(agent, task);
      approvedLaunches.set(key, (approvedLaunches.get(key) ?? 0) + 1);
    }
  };

  /** Take one approval given on the `tasks` call that started this workflow child. */
  const takeApproval = (toolName: string, input: Record<string, unknown> | undefined): boolean => {
    if (toolName !== LAUNCH_TOOL) return false;
    const key = launchKey(input?.agent, input?.task);
    const left = approvedLaunches.get(key) ?? 0;
    if (left > 1) approvedLaunches.set(key, left - 1);
    else approvedLaunches.delete(key);
    return left > 0;
  };

  /** Ask rules, allow rules and the mode baseline for one target that no deny rule matched. */
  const settle = async (target: CanonicalTarget, verdict: EvalResult, ctx: UiContext) => {
    const effective = isChild ? childMode : mode;
    if (verdict.action === "ask") {
      // FS4 child baseline: every decision that would prompt in the parent
      // fail-closes with a surface-to-parent reason (children have no TUI).
      if (isChild) return { block: true as const, reason: childAskReason(target, verdict.matchedRule) };
      return askDecision(target, verdict.matchedRule, ctx);
    }
    if (verdict.action === "allow") return undefined;

    // No rule matched — the mode baseline decides.
    if (effective === "bypassPermissions") return undefined;
    if (effective === "acceptEdits" && (target.tool === "Edit" || target.tool === "Write")) return undefined;
    if (isFreeTarget(target)) return undefined;
    if (isChild) return { block: true as const, reason: childModeReason(target, childMode, childModeWarning) };
    return askDecision(target, undefined, ctx);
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
      approvedLaunches.clear();
      publishParentPolicy();
      watcher.sync(watchedConfigFiles(cwd));
      notifyWarnings(ctx);
      updateStatus(ctx);
    }

    const target = canonicalize(event.toolName, event.input, { cwd, home, registry });
    const targets = spawnTargets(target, event.input);
    const verdicts = targets.map((each) => evaluate(rules, each, evaluateOpts));

    const denied = verdicts.find((verdict) => verdict.action === "deny");
    if (denied) return { block: true as const, reason: denied.safetyReason ?? denyReason(denied) };

    const refused = checkSpawn(event.toolName, event.input, targets, cwd, ctx);
    if (refused) return { block: true as const, reason: refused };

    const approved = takeApproval(event.toolName, event.input);
    for (const [index, each] of targets.entries()) {
      if (approved && each.family === "agent") continue;
      const blocked = await settle(each, verdicts[index]!, ctx);
      if (blocked) return blocked;
    }
    allowAgentSpawn(event.input, target, cwd, ctx);
    return undefined;
  });
}
