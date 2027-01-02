/**
 * pi-permissions — Claude-Code-parity permission engine for pi.
 *
 * #23: spawn coverage for tasks, chain and workflows lives in spawn.ts. A
 * `subagent` call's binding never exceeds the mode its child got before #23
 * (limitedMode), and no child exceeds its binding.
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
import { loadRulesNow } from "./loader.ts";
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
  currentMode,
  agentDefinition,
  configAgentModes,
  injectModeBinding,
  once,
  packageAgentsDir,
  readBoundModes,
  readInheritedMode,
  resolveChildMode,
  strictestMode,
  strictestModes,
  type Lookups,
} from "./child.ts";
import { earlierPin } from "./earlier-pins.ts";
import {
  LAUNCH_TOOL,
  agentRules,
  answeredOf,
  SPAWN_POLICY_ENV,
  WORKFLOW_TOOL,
  RESUME_TOOL,
  activeAgentName,
  batchAgents,
  clearSpawnPolicy,
  foregroundReason,
  handedPolicy,
  handedRules,
  mergeRules,
  refinesAgent,
  refusedReason,
  refusingRule,
  mergedPolicy,
  policiesOf,
  setSessionPolicy,
  dropEndedPolicies,
  dropSessionPolicy,
  endSessionPolicy,
  strictestPolicy,
  mergeNames,
  mentionsActiveAgent,
  namedAgentRule,
  publishSpawnPolicy,
  readSpawnPolicy,
  runsForeground,
  spawnTargets,
  unseenAgentsReason,
  withdrawSpawnPolicy,
  type Handed,
  type HandedRule,
  type SessionRef,
  type SpawnPolicy,
} from "./spawn.ts";
import {
  claimSession,
  emittingPackage,
  isRunning,
  lateWarning,
  markRunning,
  prepareRequirement,
  releaseEndedSessions,
  releaseLater,
  sessionEnding,
  unguardedReason,
  unguardedWarning,
  unmarkRunning,
  type Registration,
  type Requirement,
} from "./required.ts";
import { parseRuleSpec } from "./rules/parse.ts";

/** `from`: the directory of the session that starts the agent; `cwd`: the one the agent runs in. */
type SpawnRecord = { agentName: string; cwd: string; from: string };

type UiContext = {
  ui: any;
  hasUI?: boolean;
  cwd?: string;
  sessionManager?: {
    getSessionId?: () => string;
    getSessionFile?: () => string | undefined;
    getHeader?: () => { parentSession?: string } | null;
  };
};

/** Free by nature in every non-bypass baseline (no side effects to gate). */
const FREE_PI_TOOLS = new Set(["todo", "ask_user_question"]);

/** pi-subagents' announcement that it has bound a session (its docs, "In-process event-bus RPC"). */
const SUBAGENTS_READY = "subagents:rpc:v1:ready";
/** What it emits before the first child of a workflow, of `/run`, and of another extension's delegated start. */
const SUBAGENTS_STARTED = ["subagent:async-started", "subagent:slash:started", "prompt-template:subagent:started"];
/** Another extension's request to it: a single background start has read the registration before it is announced. */
const SUBAGENTS_REQUEST = "subagents:rpc:v1:request";
/** The methods of that request which start a single child; what `manage` starts is a workflow, which has its own event. */
const STARTING_METHODS = ["spawn", "resume"];
/** pi-subagents' own tools for a child's result and for a question to its supervisor. Before the guard, children that only have it needed no approval for them. */
const CHILD_TOOLS = ["structured_output", "contact_supervisor"];
/** How long after a rule file changed the policy for starts without a tool call is renewed. */
const REFRESH_MS = 100;
const ACTIVE_AGENTS = /<active_agent name="[^"]*"\/>/g;
/** Opens pi-subagents' editor first and runs in the foreground. */
const clarifies = (input: Record<string, unknown> | undefined) =>
  input?.clarify === true || (input?.options as { clarify?: unknown } | undefined)?.clarify === true;

/** Optional production-identical injection points (tests pass fakes). */
export type ExtensionDeps = {
  /** fs.watch replacement — hermetic tests drive events deterministically. */
  watchFn?: WatchFn;
  /** This copy is the one pi-subagents loads into every child (guard.ts). */
  required?: boolean;
};

export default async function permissionExtension(pi: ExtensionAPI, deps: ExtensionDeps = {}) {
  const required = deps.required === true;
  if (!required) {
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
  }

  const home = homedir();
  // A foreground child that loads this extension itself is found at session_start:
  // it runs in the parent's process, without the env marker.
  const ownProcessChild = process.env.PI_SUBAGENT_CHILD === "1";
  let isChild = ownProcessChild || required;

  // FS4 child-side inheritance inputs, read once at load (snapshot at child
  // startup — never live-tracked): the parent's binding on this spawn, which a
  // workflow script can also write, and the parent's spawn policy, which it
  // cannot. The stricter one counts, and nothing in the child loosens the binding.
  const spawnPolicy = readSpawnPolicy();
  const processPolicy = handedPolicy(spawnPolicy);
  let handed = processPolicy;
  /** The policies `handed` is merged from. The mode is resolved under each, and the strictest result counts. */
  let policies: Handed[] = handed ? [handed] : [];
  const bindingMode = readInheritedMode();
  const boundModes = readBoundModes();
  /** Identifies this session among those publishing a policy in this process; a child's own process has no parent to restore. */
  const session = ownProcessChild ? undefined : Symbol("session");
  // While a session ends, its policy is gone from the process already, but this copy may be for one of its foreground children.
  const duringShutdown = !isChild && spawnPolicy?.pid !== process.pid && sessionEnding();
  // What an ended session left goes before any extension's session_start, so that another one can register on /reload.
  if (!isChild && spawnPolicy?.pid !== process.pid && !duringShutdown) {
    releaseEndedSessions();
    dropEndedPolicies();
  }
  // Strict until session_start: pi-subagents can auto-resume a workflow before our handler has run.
  if (!isChild && spawnPolicy?.pid !== process.pid) publishSpawnPolicy({ mode: "default", agentModes: {} }, session);
  const envAgentName = process.env[CHILD_AGENT_ENV]?.trim() || undefined;
  let childAgentName = envAgentName;
  /**
   * What held for this child as a session of its own before #23: the mode a
   * foreground child starts in, or the earlier lookup for the agent name that
   * older pi-subagents put in the environment.
   */
  let startupLimit: PermissionMode | undefined;
  let startupWarning: string | undefined;
  /** The parent's `Agent` rule that keeps this child from running (refusingRule). */
  let refusal: HandedRule | undefined;
  /** Loads this extension into the children of this session (required.ts); set at session_start, never in a child. */
  let requirement: Requirement = {};
  let childMode: PermissionMode = "bypassPermissions"; // floor until resolved
  let childModeWarning: string | undefined; // children have no UI: added to block reasons

  // Session state — loaded at session_start (lazy fallback in tool_call);
  // FS5 hot-reload re-loads on the next tool call after any watched
  // rule/config/registry file changes (children in their own process run
  // without a watcher: they read fresh state at startup).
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
  /** Session approvals given for an agent inside another call: they answer no prompt about a call itself. */
  const agentCache = new AskCache();
  /** Children of an approved `tasks` call, by agent and task: an `Agent` ask rule doesn't prompt again at their launch. */
  const approvedLaunches = new Map<string, number>();
  /**
   * The limit of the last `tasks` or `chain` call that named an agent. Its launch
   * offer shows neither that nor always the same task, so until the user changes
   * the mode any offer of that agent is held to it in the foreground check.
   */
  const batchLimits = new Map<string, PermissionMode>();
  /** The starts that passed every `Agent` rule here, for children started later without a tool call to ask at. */
  let passed: { answered: Set<string>; untraced: boolean; workflow: boolean };
  const forgetAnswers = () => {
    approvedLaunches.clear();
    passed = { answered: new Set(), untraced: false, workflow: false };
  };
  forgetAnswers();
  const launchKey = (agent: unknown, task: unknown) => JSON.stringify([agent, task]);

  /** Agent files read so far: emptied for each tool call and whenever they may have changed since. */
  const lookups: Lookups = new Map();

  const reloadState = (cwd: string) => {
    const loaded = loadRulesNow({ cwd });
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
    lookups.clear();
    return loaded;
  };

  /**
   * Agents this session started, for children that see other files than it
   * does. Every session records its own starts only.
   */
  const spawned = new Map<string, SpawnRecord>();
  /**
   * The mode of an agent this session starts. What the earlier lookup finds for
   * the called name in the session's own directory counts too, whatever
   * directory the agent runs in.
   */
  const startMode = ({ agentName, cwd, from }: SpawnRecord, onRemoved?: (warning: string) => void) => {
    const pin = earlierPin({ ...agentInput(agentName, from), onRemoved });
    return { pin, mode: strictestMode(resolveChildMode({ ...agentInput(agentName, cwd), onRemoved }), pin)! };
  };
  /**
   * The same under a `subagent` call's limit, which is what such a child got
   * before #23: in a batch this session's mode, for a single start the mode the
   * earlier lookup finds, else this session's.
   */
  const limitedMode = (start: SpawnRecord, batch: boolean): PermissionMode => {
    const { pin, mode: own } = startMode(start);
    return strictestMode(own, pin && !batch ? undefined : isChild ? childMode : mode)!;
  };
  const fullName = ({ agentName, cwd }: SpawnRecord) => agentDefinition(agentInput(agentName, cwd))?.names[0] ?? agentName;
  const modesOf = (records: SpawnRecord[], modeOf: (record: SpawnRecord) => PermissionMode) =>
    strictestModes(...records.map((record) => ({ [fullName(record)]: modeOf(record) })));

  /**
   * Their modes by full name, looked up again each time, so an edited agent file
   * counts from the next start. One name can mean different agents in different
   * directories, or one agent can be started by names with different modes: the
   * strictest mode counts. A removed directory (a worktree) no longer does. The
   * limit of a `subagent` call is left out: the binding carries it, and the
   * children that rely on this record are those without a binding.
   */
  const startedAgents = () => {
    const records = [...spawned.values()].filter(({ cwd }) => existsSync(cwd));
    const startedAs = mergeNames(...records.filter((record) => fullName(record) !== record.agentName).map((record) => ({ [fullName(record)]: [record.agentName] })));
    return {
      spawnedModes: modesOf(records, (record) => startMode(record).mode),
      ...(Object.keys(startedAs).length > 0 ? { startedAs } : {}),
    };
  };
  const sessionId = (ctx: UiContext) => ctx.sessionManager?.getSessionId?.() ?? "";
  /** Set at session_start: this session's children find its policy by it. */
  let self: SessionRef = { id: "" };
  const agentPolicy = (...others: Array<Handed | undefined>): Partial<Handed> => {
    // A session started from another one's shell is no child of it, whatever its environment holds.
    const from = [isChild ? handed : undefined, ...others];
    const agentRules = mergeRules(handedRules(rules), ...from.map((each) => each?.agentRules));
    if (agentRules.length === 0) return {};
    const answered = [...new Set([...passed.answered, ...from.flatMap((each) => each?.answered ?? [])])];
    return {
      agentRules,
      ...answeredOf({
        ...(answered.length > 0 ? { answered } : {}),
        answeredUntraced: passed.untraced || from.some((each) => each?.answeredUntraced),
        answeredWorkflow: passed.workflow || from.some((each) => each?.answeredWorkflow),
      }),
    };
  };
  /** `starting`: before session_start, the policy all children share stays strict; the guard goes by the session's own. */
  const publishParentPolicy = (starting = false) => {
    const policy = { mode, agentModes: configAgentModes(childrenKeys), ...startedAgents(), ...agentPolicy() };
    // Where another session's policy was there first, this may be one of its children: session_start knows.
    if (!starting) publishSpawnPolicy(policy, session);
    else if (spawnPolicy?.pid !== process.pid) publishSpawnPolicy({ mode: "default", agentModes: {}, ...agentPolicy() }, session);
    setSessionPolicy(self, policy);
  };

  /**
   * Take the policy of the session that started this child, not only the one its
   * process shares. The guard has no other source, so the parent's alone counts;
   * for a copy the agent would have loaded anyway it only tightens.
   */
  const findParentPolicy = (ctx: UiContext) => {
    const file = ctx.sessionManager?.getHeader?.()?.parentSession;
    // Without a file it may be any session that has none.
    const parents = file || required ? policiesOf(file) : [];
    const parent = mergedPolicy(parents);
    if (!parent) return;
    const shared = required && file ? undefined : handed;
    policies = [...(shared ? [shared] : []), ...parents];
    handed = shared ? strictestPolicy(shared, parent) : parent;
  };

  /** An agent that lists the extension itself, and a background child, run index.ts too: that copy acts. */
  const standsBy = (ctx: UiContext) => required && isRunning("index", sessionId(ctx));

  /** Why the children of this session may run without this extension; undefined when they cannot. */
  const unguarded = (ctx: UiContext): string | undefined => {
    if (!isChild) return requirement.problem;
    return required || isRunning("guard", sessionId(ctx)) ? undefined : "the session that started this subagent did not load it there";
  };

  /**
   * FS4 (D8): a child's own per-agent mode beats the inherited snapshot, which
   * beats the rules-on-bypass floor; flags and defaultMode stay ignored. A child
   * whose agent is unknown might be any agent, so it takes the strictest mode
   * configured for one. Resolved once per agent name, so an edit made while the
   * child runs cannot loosen it.
   */
  const setChildMode = (cwd: string) => {
    childModeWarning = startupWarning;
    const onRemoved = (warning: string) => {
      childModeWarning = warning;
    };
    const lookups: Lookups = new Map();
    /** This child's entry in a map by full name; without a name it might be any of them. */
    const mine = (modes: Record<string, PermissionMode> = {}) => {
      if (!childAgentName) return strictestMode(...Object.values(modes));
      return Object.hasOwn(modes, childAgentName) ? modes[childAgentName] : undefined;
    };
    const modeUnder = (policy: Handed | undefined) => {
      const strictest = childAgentName ? undefined : mine(strictestModes(configAgentModes(childrenKeys), policy?.agentModes, policy?.spawnedModes, policy?.limits));
      const pins = strictest && currentMode(strictest, "strictest mode in children.agentModes or of a started agent", onRemoved);
      return resolveChildMode({
        agentName: childAgentName,
        fullNameOnly: true,
        cwd,
        children: childrenKeys,
        policyModes: policy?.agentModes,
        limits: policy?.limits,
        recorded: childAgentName ? mine(policy?.spawnedModes) : undefined,
        parentMode: policy?.mode,
        startedAs: childAgentName && policy?.startedAs && Object.hasOwn(policy.startedAs, childAgentName) ? policy.startedAs[childAgentName] : undefined,
        inherited: strictestMode(bindingMode, policy?.mode, pins),
        home,
        agentDir: getPiAgentDir(),
        onRemoved,
        lookups,
      });
    };
    const resolved = policies.length > 0 ? policies.map(modeUnder) : [modeUnder(undefined)];
    const limits = [bindingMode, mine(boundModes)].map((limit) => limit && currentMode(limit, "mode inherited from the parent session", onRemoved));
    childMode = strictestMode(...resolved, ...limits, startupLimit)!;
  };

  /**
   * Hand this child's mode to its own children. Children sharing one process
   * (siblings in a runner, or a foreground child and its parent) share this
   * variable too: once another one has published, everything is held to the
   * strictest mode among them.
   */
  let published: string | undefined;
  let foreign: SpawnPolicy | undefined;
  /** Whether this child has published at all. The guard does so only once its child starts an agent. */
  let handsOn = false;
  const publishChildPolicy = () => {
    handsOn = true;
    const started = startedAgents();
    setSessionPolicy(self, { mode: childMode, agentModes: strictestModes(configAgentModes(childrenKeys), handed?.agentModes), ...started, ...(handed?.limits ? { limits: handed.limits } : {}), ...agentPolicy() });
    // The guard's children find that one. In the shared one it would limit its parent's other children.
    if (required) return;
    const current = readSpawnPolicy();
    if (current?.pid === process.pid && process.env[SPAWN_POLICY_ENV] !== published) foreign = current;
    const shared = strictestMode(childMode, foreign?.mode)!;
    const capped = (modes: Record<string, PermissionMode>) =>
      Object.fromEntries(Object.entries(modes).map(([name, each]) => [name, strictestMode(each, shared)!]));
    const agentModes = strictestModes(configAgentModes(childrenKeys), handed?.agentModes, foreign?.agentModes);
    const recorded = strictestModes(started.spawnedModes, foreign?.spawnedModes);
    const startedAs = mergeNames(started.startedAs, foreign?.startedAs);
    const limits = strictestModes(handed?.limits, foreign?.limits);
    publishSpawnPolicy({
      mode: shared,
      agentModes: foreign ? capped(agentModes) : agentModes,
      spawnedModes: foreign ? capped(recorded) : recorded,
      ...(Object.keys(startedAs).length > 0 ? { startedAs } : {}),
      ...(Object.keys(limits).length > 0 ? { limits } : {}),
      ...agentPolicy(foreign),
      upstream: processPolicy ?? null,
    }, session);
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
    agentCache.clear();
    forgetAnswers();
    batchLimits.clear();
    lookups.clear();
    publishParentPolicy();

    ctx.ui.notify(`Permission mode: ${getModeMeta(mode).label}`, "info");
    updateStatus(ctx);
  };

  const resolveStartupMode = (loaded: LoadedConfig, warn: (text: string) => void) => {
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
          warn(`--permission-mode: ${REMOVED_MODE_MESSAGE}`);
        } else if (isValidMode(flagMode)) {
          mode = flagMode;
          modeOrigin = "flag";
        } else {
          mode = normalizeMode(loaded.keys.defaultMode, DEFAULT_MODE);
          modeOrigin = loaded.keys.defaultMode && mode === loaded.keys.defaultMode ? "config" : "hard-default";
          warn(`Unknown --permission-mode "${flagMode}" — using ${getModeMeta(mode).label}`);
        }
      } else {
        mode = normalizeMode(loaded.keys.defaultMode, DEFAULT_MODE);
        modeOrigin = loaded.keys.defaultMode && mode === loaded.keys.defaultMode ? "config" : "hard-default";
      }
    }
  };

  const registerGuard = async (id: string, from?: { dir: string | undefined }) => {
    const register = await prepareRequirement(pi, from);
    releaseEndedSessions();
    dropEndedPolicies();
    settleRegistration(id, register);
  };
  let registeredFor: string | undefined;
  /** Holds the session while pi-subagents' function is still loading. */
  let claimed: Registration | undefined;
  const settleRegistration = (id: string, register: (id: string) => Requirement) => {
    claimed?.dispose(); // nothing can start in between
    claimed = undefined;
    if (requirement.registration && registeredFor === id) return; // also when pi sends session_start twice
    requirement.registration?.dispose();
    requirement = register(id);
    registeredFor = id;
  };
  const warnUser = (text: string, ctx: UiContext) => {
    ctx.ui.notify(text, "warning");
    if (!ctx.hasUI) console.error(text);
  };
  /** Set by session_start. */
  let boundTo: UiContext | undefined;
  /**
   * pi-subagents shows itself after session_start found none: its tools and its
   * commands are all hidden. Schedules, RPC and delegated starts still work then.
   */
  const registerLate = async (from: { dir: string | undefined }) => {
    claimed ??= claimSession(self.id);
    const register = await prepareRequirement(pi, from);
    if (!boundTo) return; // the session ended meanwhile
    settleRegistration(self.id, register);
    if (requirement.problem) warnUser(unguardedWarning(requirement.problem), boundTo);
  };
  const unseen = () => boundTo !== undefined && !requirement.agentNamed && !requirement.problem;
  /**
   * pi-subagents resumes interrupted workflows soon after its own session_start,
   * which comes before this one when it is listed first. It announces the
   * session then, and each start before its first child; the start another
   * extension requests, which can come right after, shows by the request. The
   * rules load at the announcement and the guard registers at the start. Not
   * sooner, because another extension's session_start may be about to register its own.
   */
  let announced: { id: string; register: Promise<(id: string) => Requirement> } | undefined;
  let announcedFrom: { dir: string | undefined } | undefined;
  /** A request that came before the announcement reached this extension. */
  let requested = false;
  const onStart = async () => {
    requested = true;
    const at = announced;
    if (!at || registeredFor === at.id) return;
    claimed ??= claimSession(at.id);
    const register = await at.register;
    if (announced === at && registeredFor !== at.id) settleRegistration(at.id, register);
  };
  if (!isChild) {
    pi.events?.on(SUBAGENTS_READY, (data) => {
      const at = (data as { session?: { cwd?: unknown; sessionId?: unknown; sessionFile?: unknown } } | undefined)?.session;
      if (boundTo && !unseen()) return;
      const from = { dir: emittingPackage() };
      if (boundTo) return registerLate(from);
      if (isChild || typeof at?.sessionId !== "string" || typeof at.cwd !== "string" || self.id === at.sessionId) return;
      const ref = { id: at.sessionId, ...(typeof at.sessionFile === "string" ? { file: at.sessionFile } : {}) };
      const cwd = resolve(at.cwd);
      announcedFrom = from;
      announced = { id: ref.id, register: prepareRequirement(pi, from) };
      announced.register.catch(() => {}); // session_start runs into the same
      const starting = requested ? onStart() : undefined;
      // At once: a child that was requested just now reads the policy when its process starts.
      resolveStartupMode(reloadState(cwd), () => {});
      self = ref;
      publishParentPolicy(true);
      return starting;
    });
    for (const event of SUBAGENTS_STARTED) {
      pi.events?.on(event, () => {
        // Without the announcement, an older pi-subagents.
        const dir = unseen() ? emittingPackage() : undefined;
        return dir ? registerLate({ dir }) : onStart();
      });
    }
    pi.events?.on(SUBAGENTS_REQUEST, (data) => {
      if (STARTING_METHODS.includes(String((data as { method?: unknown } | undefined)?.method))) return onStart();
    });
  }

  pi.on("session_start", async (_event, ctx: UiContext & { getSystemPrompt?: () => string }) => {
    const cwd = resolve(ctx.cwd ?? process.cwd());
    const systemPrompt = ctx.getSystemPrompt?.();
    let onTime = false;
    if (!isChild && (spawnPolicy?.pid === process.pid || duringShutdown) && mentionsActiveAgent(systemPrompt)) {
      isChild = true;
      // Its own pi-subagents, if the agent lists that as well: pi-subagents hands the guard on itself.
      announced = undefined;
      for (const own of [claimed, requirement.registration]) own?.dispose();
      claimed = undefined;
      requirement = {};
      if (session) withdrawSpawnPolicy(session); // what it published for a session of its own
    }
    if (!isChild) {
      onTime = announced?.id === sessionId(ctx);
      await registerGuard(sessionId(ctx), announcedFrom);
      announced = undefined;
    }
    const loaded = reloadState(cwd);
    cache.clear();
    agentCache.clear();
    self = { id: sessionId(ctx), file: ctx.sessionManager?.getSessionFile?.() };
    if (isChild) findParentPolicy(ctx);

    if (!ownProcessChild && !required) {
      resolveStartupMode(loaded, (text) => ctx.ui.notify(text, "warning"));
    }
    if (isChild) {
      startupWarning = undefined;
      const onRemoved = (warning: string) => {
        startupWarning = warning;
      };
      startupLimit = ownProcessChild
        ? earlierPin({ agentName: envAgentName, cwd, children: childrenKeys, home, agentDir: getPiAgentDir(), onRemoved })
        : required ? undefined : mode;
      setChildMode(cwd);
      // Here it still stops the start. A prompt that names several agents is settled in before_agent_start.
      const named = new Set([...(systemPrompt ?? "").matchAll(ACTIVE_AGENTS)].map(([tag]) => activeAgentName({ customPrompt: tag })));
      const rule = required && named.size === 1 ? refusingRule(handed, [...named][0]) : undefined;
      if (rule) throw new Error(refusedReason(rule, [...named][0]));
    }

    // FS5: watch the three pi rule/config scopes + the MCP registry inputs;
    // changes mark the watcher dirty and apply from the next tool call, and
    // soon after to the policy that children started without one read.
    if (!ownProcessChild) {
      watcher.onDirty = () => {
        refreshTimer ??= setTimeout(() => {
          try {
            refreshPolicy(cwd);
          } catch {
            // the next tool call runs into the same and can report it
          }
        }, REFRESH_MS).unref();
      };
      watcher.sync(watchedConfigFiles(cwd));
    }
    if (!isChild) {
      warned.clear();
      notifyWarnings(ctx);
      updateStatus(ctx);
      publishParentPolicy();
      boundTo = ctx;
      const warning = requirement.problem ? unguardedWarning(requirement.problem) : ctx.hasUI && !onTime ? lateWarning(pi) : undefined;
      if (warning) warnUser(warning, ctx);
    }
    // A copy that took this child for a session of its own must not stand in for the guard.
    if (isChild) markRunning(required ? "guard" : "index", sessionId(ctx));
  });

  let refreshTimer: NodeJS.Timeout | undefined;
  /** An ask or deny rule changed since the last tool call, so an approval given meanwhile goes as well. */
  let staleAnswers = false;
  const stopWatching = () => {
    clearTimeout(refreshTimer);
    watcher.onDirty = undefined;
    watcher.stop();
  };
  /**
   * A changed rule file counts for starts without a tool call as well. The
   * watcher stays dirty: the next tool call still does everything that comes
   * with a reload there (caches, warnings, status).
   */
  const refreshPolicy = (cwd: string) => {
    refreshTimer = undefined;
    watcher.sync(watchedConfigFiles(cwd)); // first, so that no later change is missed
    const before = askedSpecs();
    reloadState(cwd);
    if (askedSpecs() !== before) {
      staleAnswers = true;
      forgetAnswers();
    }
    renewPolicy();
  };
  const renewPolicy = () => {
    if (!isChild) publishParentPolicy();
    else if (handsOn) publishChildPolicy(); // a foreground child; its own mode stays fixed
  };

  // The agent's name comes with the prompt, so this runs before any tool call.
  pi.on("before_agent_start", async (event, ctx) => {
    if (!isChild) return;
    if (standsBy(ctx)) {
      stopWatching();
      return;
    }
    const agentName = activeAgentName(event.systemPromptOptions) ?? childAgentName;
    if (agentName !== childAgentName) {
      childAgentName = agentName;
      setChildMode(resolve(ctx.cwd ?? process.cwd()));
    }
    // A pi started from a subagent's shell inherits a child's environment but is none: a child has a name, or at least the guard.
    const isAgent = childAgentName !== undefined || required || isRunning("guard", sessionId(ctx));
    refusal = isAgent ? refusingRule(handed, childAgentName) : undefined;
    lookups.clear();
    if (!required) publishChildPolicy(); // the guard: once it starts an agent
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    stopWatching();
    announced = undefined; // whatever still loads for it registers nothing
    boundTo = undefined;
    unmarkRunning(required ? "guard" : "index", sessionId(ctx));
    // pi-subagents may stop its workflows only after this handler, so what their children need stays until the next session.
    if (!isChild) endSessionPolicy(self);
    else if (!standsBy(ctx)) dropSessionPolicy(self);
    if (!isChild) {
      releaseLater({ registration: requirement.registration ?? claimed, over: () => {
        try {
          pi.getFlag("permission-mode");
          return false;
        } catch {
          return true; // pi drops the extensions of a session once all of them have handled its end
        }
      } });
    }
    if (session) (isChild ? withdrawSpawnPolicy : clearSpawnPolicy)(session);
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
    loadedIntoChildren: requirement.problem ?? (requirement.agentNamed ? true : undefined),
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
    approvals: AskCache,
  ) => {
    const result = await resolveAsk({
      target,
      matchedRule,
      ctx,
      mode,
      cache: approvals,
      home,
      riskLists: dangerLists,
      onDialogClosed: () => lookups.clear(),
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
    ...(isChild && handed ? { policyModes: handed.agentModes, limits: handed.limits } : {}),
    inherited: isChild ? childMode : mode,
    home,
    agentDir: getPiAgentDir(),
    builtinAgentsDir: once(lookups, "built-in agents", () =>
      packageAgentsDir(pi.getAllTools?.().find((tool) => tool.name === "subagent")?.sourceInfo?.path)),
    lookups,
  });
  /** pi-subagents looks the agent up in the child's own directory. */
  const spawnCwd = (cwd: string, own: unknown) => (typeof own === "string" ? resolve(cwd, own) : cwd);

  /** Whether each workflow child will come back as a `subagent_launch` call; never inside a child. */
  const launchesOffered = () => !isChild && (pi.getAllTools?.() ?? []).some((tool) => tool.name === LAUNCH_TOOL);

  /**
   * FS4/#23 spawn gate, run before any prompt: refuse a spawn whose mode or
   * Agent(name) rules cannot reach the child. Collects the agents it would start
   * in `starts`.
   */
  const checkSpawn = (
    toolName: string,
    input: Record<string, unknown> | undefined,
    targets: CanonicalTarget[],
    cwd: string,
    ctx: UiContext,
    starts: SpawnRecord[],
  ): string | undefined => {
    if (toolName !== WORKFLOW_TOOL && !targets.some((target) => target.family === "agent")) return undefined;
    const offered = launchesOffered();
    const problem = unguarded(ctx);
    // A workflow script can start a foreground child in ways its launch offer does not show.
    if (problem && (toolName === WORKFLOW_TOOL || refinesAgent(toolName, input))) return unguardedReason(toolName, problem);
    const resumed = toolName === LAUNCH_TOOL && typeof input?.resume === "string";
    if ((toolName === WORKFLOW_TOOL && !offered) || (resumed && !input?.agent)) {
      const rule = namedAgentRule(rules);
      if (rule) return unseenAgentsReason(rule);
    }
    if (toolName === WORKFLOW_TOOL) return undefined;
    if (refinesAgent(toolName, input)) {
      // Always in the foreground, where the child keeps to its own mode.
      starts.push({ agentName: targets[0]!.agent!, cwd, from: cwd });
      return undefined;
    }

    // The children of a batch take no `async` from the call; where they are offered, the offer decides.
    const batch = toolName === "subagent" ? batchAgents(input) : [];
    const spawns = batch.length > 0
      ? batch.map(({ agent, cwd: own }) => ({ agent, cwd: own ?? input?.cwd, async: undefined }))
      : [{ agent: targets[0]!.agent, cwd: input?.cwd, async: input?.async }];
    for (const spawn of spawns) {
      const agent = agentInput(spawn.agent, spawnCwd(cwd, spawn.cwd));
      const onRemoved = (warning: string) => warnOnce(warning, ctx);
      const start = spawn.agent ? { agentName: spawn.agent, cwd: agent.cwd, from: cwd } : undefined;
      const own = start ? startMode(start, onRemoved).mode : agent.inherited;
      if (start) starts.push(start);
      const childSpawnMode = !start ? own
        : toolName === LAUNCH_TOOL ? strictestMode(own, batchLimits.get(start.agentName))!
        : limitedMode(start, batch.length > 0);
      // A resumed child always runs in the background.
      if ((childSpawnMode === "bypassPermissions" && !problem) || resumed || (batch.length > 0 && offered)) continue;
      const target = targets.find((each) => each.agent === spawn.agent) ?? targets[0]!;
      const foreground = runsForeground(spawn.async, agent, agent.agentDir, !isChild);
      if (foreground && childSpawnMode !== "bypassPermissions") return foregroundReason(target, getModeMeta(childSpawnMode).label);
      if (problem && (foreground || clarifies(input))) return unguardedReason(target.spec, problem);
    }
    return undefined;
  };

  /**
   * FS4 Agent(name) spawn support: after a `subagent` call is allowed, bind the
   * child to its mode by merging it into input.extensionBindings under our
   * namespace (D8 snapshot; a child's own childMode is what it hands on, so
   * grandchildren inherit through the chain). The binding's `mode` is an upper
   * limit for every child of the call, by whatever name it knows itself; for a
   * batch that is this session's mode. `agents` holds the limit of each agent
   * the call names.
   * Best-effort: a frozen input never breaks the spawn itself. Workflows get no
   * binding (pi-subagents refuses one on a workflow that resumes a child); the
   * spawn policy covers them.
   */
  const allowAgentSpawn = (input: Record<string, unknown> | undefined, target: CanonicalTarget, cwd: string, starts: SpawnRecord[]) => {
    if (target.piTool !== "subagent") return;
    const batch = batchAgents(input);
    const isBatch = batch.length > 0;
    const agents = modesOf(starts, (start) => limitedMode(start, isBatch));
    if (isBatch) for (const { agentName } of starts) batchLimits.delete(agentName);
    if (isBatch) for (const start of starts) batchLimits.set(start.agentName, strictestMode(batchLimits.get(start.agentName), limitedMode(start, true))!);
    const limit = strictestMode(isChild ? childMode : mode, earlierPin(agentInput(target.agent, cwd)))!;
    injectModeBinding(input, isBatch || !starts[0] ? limit : limitedMode(starts[0], false), agents);
    if (!launchesOffered()) return;
    for (const { agent, task } of batch) {
      const key = launchKey(agent, task);
      approvedLaunches.set(key, (approvedLaunches.get(key) ?? 0) + 1);
    }
  };

  /** The rules that can prompt for or block a launch. */
  const askedSpecs = () => JSON.stringify(rules.filter(({ action }) => action !== "allow").map(({ action, spec }) => [action, spec]));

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
  const settle = async (target: CanonicalTarget, verdict: EvalResult, ctx: UiContext, approvals = cache) => {
    const effective = isChild ? childMode : mode;
    if (verdict.action === "ask") {
      // FS4 child baseline: every decision that would prompt in the parent
      // fail-closes with a surface-to-parent reason (children have no TUI).
      if (isChild) return { block: true as const, reason: childAskReason(target, verdict.matchedRule) };
      return askDecision(target, verdict.matchedRule, ctx, approvals);
    }
    if (verdict.action === "allow") return undefined;
    if (required && CHILD_TOOLS.includes(target.piTool)) return undefined;

    // No rule matched — the mode baseline decides.
    if (effective === "bypassPermissions") return undefined;
    if (effective === "acceptEdits" && (target.tool === "Edit" || target.tool === "Write")) return undefined;
    if (isFreeTarget(target)) return undefined;
    if (isChild) return { block: true as const, reason: childModeReason(target, childMode, childModeWarning) };
    return askDecision(target, undefined, ctx, approvals);
  };

  pi.on("tool_call", async (event, ctx) => {
    if (standsBy(ctx)) return undefined;
    if (refusal) return { block: true as const, reason: refusedReason(refusal, childAgentName) };
    const cwd = resolve(ctx.cwd ?? process.cwd());
    if (!rulesLoaded) reloadState(cwd); // defensive: call before session_start
    lookups.clear();

    // FS5 hot-reload: a watched rule/config/registry file changed since the
    // last call — re-read everything (also rebuilds the MCP registry), clear
    // the session ask-cache (a removed rule must not keep honoring old
    // approvals), re-sync watchers (picks up directories created since the
    // last sync), and refresh the status-bar rule counts.
    if (watcher.isDirty()) {
      watcher.clearDirty();
      const before = askedSpecs();
      reloadState(cwd);
      cache.clear();
      agentCache.clear();
      // An allow rule saved from a dialog also lands here; it takes no answer back.
      if (staleAnswers || askedSpecs() !== before) forgetAnswers();
      staleAnswers = false;
      watcher.sync(watchedConfigFiles(cwd));
      renewPolicy();
      if (!isChild) {
        notifyWarnings(ctx);
        updateStatus(ctx);
      }
    }

    const target = canonicalize(event.toolName, event.input, { cwd, home, registry });
    const { call, agents } = spawnTargets(target, event.input);
    const verdict = evaluate(rules, call, evaluateOpts);
    const named = agents.map((agent) => ({ agent, verdict: evaluate(agentRules(rules, call), agent, evaluateOpts) }));

    const denied = [verdict, ...named.map((each) => each.verdict)].find(({ action }) => action === "deny");
    if (denied) return { block: true as const, reason: denied.safetyReason ?? denyReason(denied) };

    const starts: SpawnRecord[] = [];
    const refused = checkSpawn(event.toolName, event.input, agents.length > 0 ? agents : [call], cwd, ctx, starts);
    if (refused) return { block: true as const, reason: refused };

    const approved = takeApproval(event.toolName, event.input);
    for (const each of named) {
      if (each.verdict.action !== "ask" || approved) continue;
      const blocked = await settle(each.agent, each.verdict, ctx, agentCache);
      if (blocked) return blocked;
    }
    const blocked = await settle(call, verdict, ctx);
    if (blocked) return blocked;
    for (const start of starts) {
      spawned.set(JSON.stringify([start.agentName, start.cwd]), start);
      // A child's own ask rules refuse; what passes them was asked of nobody, and its parent's rules may differ.
      if (isChild) continue;
      passed.answered.add(start.agentName);
      // A deny rule needs the real name too: it matches the short name of an agent that was never started.
      if (!rules.some(({ family, action }) => family === "agent" && action !== "allow")) continue;
      const agent = agentDefinition(agentInput(start.agentName, start.cwd))?.names[0];
      const name = await requirement.agentNamed?.(start.agentName, start.cwd, ctx.isProjectTrusted?.()) ?? agent;
      if (name) passed.answered.add(name);
      // Asked and approved, but nobody can say for which agent.
      else if ([verdict, ...named.map((each) => each.verdict)].some(({ action, matchedRule }) => action === "ask" && matchedRule?.family === "agent")) passed.untraced = true;
    }
    passed.workflow ||= !isChild && event.toolName === WORKFLOW_TOOL && !launchesOffered();
    if (isChild) {
      // Also for a workflow: another session in this process may have published since.
      if (starts.length > 0 || event.toolName === WORKFLOW_TOOL || (required && event.toolName === RESUME_TOOL)) publishChildPolicy();
    } else if (starts.length > 0 || event.toolName === WORKFLOW_TOOL) publishParentPolicy();
    allowAgentSpawn(event.input, target, cwd, starts);
    return undefined;
  });
}
