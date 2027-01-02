/**
 * Spawn coverage beyond single-agent `subagent` calls (#23): `tasks`, `chain`
 * and `subagent_workflow`.
 *
 * pi-subagents carries `extensionBindings` only where the call or a script sets
 * them, and a workflow script can write its own. The spawn policy travels in
 * process.env instead: the background runner copies the parent's environment,
 * so every background child gets it and no tool call can edit it. The child
 * finds out which agent it is from the `<active_agent>` tag pi-subagents puts
 * at the start of the agent's system prompt.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDefinition, configAgentModes, strictestMode, strictestModes, validModeOrUndefined, type AgentOverrideInput, type EnvLike } from "./child.ts";
import type { PermissionMode } from "./modes.ts";
import type { CanonicalTarget, ParsedRule } from "./types.ts";

export const SPAWN_POLICY_ENV = "PI_PERMISSIONS_SPAWN_POLICY";
/** pi-subagents' nested call that offers each workflow child to permission hooks. */
export const LAUNCH_TOOL = "subagent_launch";
export const WORKFLOW_TOOL = "subagent_workflow";
export const RESUME_TOOL = "subagent_resume";
/** Its `refine` runs this agent in the foreground, whatever agent it is about. */
const REFINE_TOOL = "subagent_refine";
const REFINE_AGENT = "reviewer";
export const refinesAgent = (toolName: string, input: Record<string, unknown> | undefined): boolean => toolName === REFINE_TOOL && input?.op === "refine";

export type SpawnPolicy = {
  /** Process that published it. */
  pid: number;
  /** Mode children started from that process inherit. */
  mode: PermissionMode;
  /** The publisher's `children.agentModes`. */
  agentModes: Record<string, PermissionMode>;
  /** Agent modes that only the session which started the publisher has, not the process (strictestPolicy). They can only tighten: they override no agent's own file. */
  limits?: Record<string, PermissionMode>;
  /** The mode of every agent the publisher itself started, by full name; see resolveChildMode. */
  spawnedModes?: Record<string, PermissionMode>;
  /** The short names and aliases it used for them, by full name. */
  startedAs?: Record<string, string[]>;
  /** The `Agent` deny and ask rules of the publisher, for starts no tool call showed it (refusingRule). */
  agentRules?: HandedRule[];
  /** Agents whose start passed those rules in the publisher, by the name used and the full name. */
  answered?: string[];
  /** One of them was started by a name the publisher could not trace to an agent file: its real name is unknown. */
  answeredUntraced?: boolean;
  /** A workflow whose starts are not offered passed the rules on every agent. */
  answeredWorkflow?: boolean;
  /** Set by a child: what it was itself handed, for siblings in the same runner. */
  upstream?: Handed | null;
};
export type Handed = Omit<SpawnPolicy, "pid" | "upstream">;
/** `agent` is unset for a rule on every agent. */
export type HandedRule = { action: "deny" | "ask"; agent?: string; spec: string; source: string };

/** Lists of names merged by key; anything that is not a list is dropped. */
export function mergeNames(...maps: Array<Record<string, unknown> | undefined>): Record<string, string[]> {
  const merged = new Map<string, string[]>();
  for (const [key, names] of maps.flatMap((map) => Object.entries(map ?? {}))) {
    if (Array.isArray(names)) merged.set(key, [...new Set([...(merged.get(key) ?? []), ...names.filter((name) => typeof name === "string")])]);
  }
  return Object.fromEntries(merged);
}

export const answeredOf = ({ answered, answeredUntraced, answeredWorkflow }: Partial<Handed>): Partial<Handed> => ({
  ...(answered ? { answered } : {}),
  ...(answeredUntraced ? { answeredUntraced } : {}),
  ...(answeredWorkflow ? { answeredWorkflow } : {}),
});

/** The `Agent` deny and ask rules, as a child gets them. */
export function handedRules(rules: ParsedRule[]): HandedRule[] {
  return rules.flatMap((rule) => rule.family !== "agent" || rule.action === "allow" ? []
    : [{ action: rule.action, ...(rule.agentName === undefined ? {} : { agent: rule.agentName }), spec: rule.spec, source: rule.sources[0] ?? "unknown source" }]);
}

export function mergeRules(...lists: Array<HandedRule[] | undefined>): HandedRule[] {
  return [...new Map(lists.flatMap((list) => list ?? []).map((rule) => [JSON.stringify([rule.action, rule.agent, rule.source]), rule])).values()];
}

const validRules = (raw: unknown): HandedRule[] => (Array.isArray(raw) ? raw as Array<Partial<HandedRule> | null> : []).flatMap((rule) =>
  rule && (rule.action === "deny" || rule.action === "ask") && (rule.agent === undefined || typeof rule.agent === "string")
    ? [{ action: rule.action, ...(rule.agent === undefined ? {} : { agent: rule.agent }), spec: String(rule.spec), source: String(rule.source) }] : []);

/**
 * The parent's `Agent` rule that keeps this child from running: a deny rule, or
 * an ask rule nobody answered. Only a start no tool call showed the parent gets
 * here with one (a resume, schedule, command or RPC, or a workflow in a child).
 * A packaged agent (`team.worker`) the parent never started counts by its short
 * name too, as it does in a call.
 */
export function refusingRule(policy: Handed | undefined, agent: string | undefined): HandedRule | undefined {
  const answered = agent !== undefined && policy?.answered?.includes(agent) === true;
  const names = agent === undefined ? [] : answered ? [agent] : [agent, agent.slice(agent.lastIndexOf(".") + 1)];
  // Without a name it might be any agent.
  const applies = (rule: HandedRule) => rule.agent === undefined || agent === undefined || names.includes(rule.agent);
  const rules = policy?.agentRules?.filter(applies) ?? [];
  const open = answered || policy?.answeredUntraced ? undefined : rules.find((rule) => rule.agent !== undefined || !policy?.answeredWorkflow);
  return rules.find(({ action }) => action === "deny") ?? open;
}

export function refusedReason(rule: HandedRule, agent: string | undefined): string {
  if (agent === undefined) {
    return `Blocked by child permission policy: ${rule.action} rule ${rule.spec} (from ${rule.source}) may apply to this subagent. `
      + "pi-subagents did not say which agent it is, so a rule on any agent keeps it from running. Change the rule to run it.";
  }
  return `Blocked by child permission policy: ${rule.action} rule ${rule.spec} (from ${rule.source}) keeps agent ${agent} from running. `
    + (rule.action === "deny" ? "Use another agent, or change the rule."
      : "This start could not ask (a resume, schedule, command or RPC start, or a workflow inside a subagent). "
        + `Start it once as ${agent} with the subagent tool and approve it; later starts then work until the mode or an ask or deny rule changes, or the session is reloaded or reopened.`);
}

function validHanded(raw: Partial<Handed> | null | undefined): Handed | undefined {
  const mode = validModeOrUndefined(raw?.mode);
  if (!raw || !mode) return undefined;
  return {
    mode,
    agentModes: configAgentModes({ agentModes: raw.agentModes }),
    spawnedModes: configAgentModes({ agentModes: raw.spawnedModes }),
    ...(raw.limits ? { limits: configAgentModes({ agentModes: raw.limits }) } : {}),
    ...(raw.startedAs && typeof raw.startedAs === "object" ? { startedAs: mergeNames(raw.startedAs) } : {}),
    ...(raw.agentRules ? { agentRules: validRules(raw.agentRules) } : {}),
    ...answeredOf({
      ...(Array.isArray(raw.answered) ? { answered: raw.answered.filter((name) => typeof name === "string") } : {}),
      answeredUntraced: raw.answeredUntraced === true,
      answeredWorkflow: raw.answeredWorkflow === true,
    }),
  };
}

export function readSpawnPolicy(env: EnvLike = process.env): SpawnPolicy | undefined {
  try {
    const raw = JSON.parse(env[SPAWN_POLICY_ENV] ?? "null") as Partial<SpawnPolicy> | null;
    const policy = validHanded(raw);
    if (!raw || !policy) return undefined;
    const upstream = raw.upstream === undefined ? {} : { upstream: validHanded(raw.upstream) ?? null };
    return { pid: Number(raw.pid), ...policy, ...upstream };
  } catch {
    return undefined;
  }
}

/** What this process was handed: a sibling child may already have published its own. */
export function handedPolicy(policy: SpawnPolicy | undefined): Handed | undefined {
  return policy?.pid === process.pid && policy.upstream !== undefined ? policy.upstream ?? undefined : policy;
}

/**
 * What each session in this process published last, the latest at the end.
 * Kept on globalThis because every session loads its own copy of this module.
 */
function publishedPolicies(): Map<symbol, string> {
  const store = globalThis as { [key: symbol]: Map<symbol, string> | undefined };
  return store[Symbol.for("pi-permissions.published-policies")] ??= new Map();
}

/** `session` identifies the publisher, for a session that shares its process with its parent or foreground children. */
export function publishSpawnPolicy(policy: Omit<SpawnPolicy, "pid">, session?: symbol): void {
  const raw = JSON.stringify({ pid: process.pid, ...policy });
  process.env[SPAWN_POLICY_ENV] = raw;
  if (!session) return;
  publishedPolicies().delete(session); // moves it to the end
  publishedPolicies().set(session, raw);
}

/** The policies of single sessions, by session file, next to the one policy above that a whole process shares. */
export const SESSION_POLICIES_ENV = "PI_PERMISSIONS_SESSION_POLICIES";
/** Key of a session without a file (`--no-session`): its children cannot name it. */
const FILELESS = "id:";

/**
 * What each session hands to its children. Sessions in one process share the
 * spawn policy variable, so a child of a foreground child would find there what
 * its grandparent published; it looks its parent up here instead. A background
 * child reads the entries from the environment it was started with.
 */
function sessionPolicies(): Record<string, Handed> {
  const store = globalThis as { [key: symbol]: Record<string, Handed> | undefined };
  const key = Symbol.for("pi-permissions.session-policies");
  if (store[key]) return store[key];
  let inherited: Record<string, Handed> = {};
  try {
    // Another pi started from a session's shell has no parent among these.
    const raw = process.env.PI_SUBAGENT_CHILD === "1" ? JSON.parse(process.env[SESSION_POLICIES_ENV] ?? "{}") as Record<string, Partial<Handed>> : {};
    inherited = Object.fromEntries(Object.entries(raw).flatMap(([name, each]) => {
      const policy = validHanded(each);
      return policy ? [[name, policy]] : [];
    }));
  } catch {
    // unreadable: the shared policy still counts
  }
  return store[key] = inherited;
}

export type SessionRef = { id: string; file?: string | undefined };

const nameOf = ({ id, file }: SessionRef) => file ?? FILELESS + id;
/** The top-level sessions of this process that ended, by the same names. */
const ended = (): Set<string> => {
  const store = globalThis as { [key: symbol]: Set<string> | undefined };
  return store[Symbol.for("pi-permissions.ended-sessions")] ??= new Set();
};

function publishSessionPolicies(): void {
  const all = sessionPolicies();
  if (Object.keys(all).length > 0) process.env[SESSION_POLICIES_ENV] = JSON.stringify(all);
  else delete process.env[SESSION_POLICIES_ENV];
}

export function setSessionPolicy(session: SessionRef, policy: Handed): void {
  ended().delete(nameOf(session));
  sessionPolicies()[nameOf(session)] = policy;
  publishSessionPolicies();
}

export function dropSessionPolicy(session: SessionRef): void {
  delete sessionPolicies()[nameOf(session)];
  publishSessionPolicies();
}

/** A top-level session ends: a child it is still starting finds its policy until the next session starts. */
export const endSessionPolicy = (session: SessionRef) => void ended().add(nameOf(session));

/** The next top-level session starts: a child of an ended one that it resumes gets the new session's policy. */
export function dropEndedPolicies(): void {
  for (const name of ended()) delete sessionPolicies()[name];
  ended().clear();
  publishSessionPolicies();
}

/** The policy of the session with this file; without a file those of all sessions that have none, the top-level one first. */
export function policiesOf(file: string | undefined): Handed[] {
  const all = sessionPolicies();
  if (file) return all[file] ? [all[file]] : [];
  const fileless = Object.keys(all).filter((name) => name.startsWith(FILELESS));
  const running = fileless.filter((name) => !ended().has(name));
  return (running.length > 0 ? running : fileless).map((name) => all[name]!);
}

/** Several policies as the one a child hands on, with the approvals of the first. */
export function mergedPolicy(policies: Handed[]): Handed | undefined {
  return policies.reduce<Handed | undefined>((merged, policy) => (merged ? {
    ...strictestPolicy(merged, policy),
    answered: undefined, answeredUntraced: undefined, answeredWorkflow: undefined,
    ...answeredOf(merged),
  } : policy), undefined);
}

/**
 * Two policies as one, for what a child hands on: `a` with whatever is stricter
 * in `b`. An agent mode of `b` beats the agent's own file and the session's mode,
 * so it could loosen what an agent gets under `a`: it goes on as a limit. Which
 * agents each started is for the child itself (setChildMode). Approvals are
 * `b`'s, its own parent's.
 */
export function strictestPolicy(a: Handed, b: Handed): Handed {
  return {
    mode: strictestMode(a.mode, b.mode)!,
    agentModes: a.agentModes,
    limits: strictestModes(a.limits, b.limits, b.agentModes),
    agentRules: mergeRules(a.agentRules, b.agentRules),
    ...answeredOf(b),
  };
}

/** A top-level session ends. */
export function clearSpawnPolicy(session: symbol): void {
  publishedPolicies().delete(session);
  if (readSpawnPolicy()?.pid === process.pid) delete process.env[SPAWN_POLICY_ENV];
}

/** A foreground child ends: if its policy still counts, the latest one of the sessions still running replaces it. */
export function withdrawSpawnPolicy(session: symbol): void {
  const own = publishedPolicies().get(session);
  publishedPolicies().delete(session);
  if (own === undefined || process.env[SPAWN_POLICY_ENV] !== own) return;
  const latest = [...publishedPolicies().values()].at(-1);
  if (latest === undefined) delete process.env[SPAWN_POLICY_ENV];
  else process.env[SPAWN_POLICY_ENV] = latest;
}

const ACTIVE_AGENT = /<active_agent name="([^"]*)"\/>/;

const unescapeXml = (value: string): string =>
  value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

export type PromptOptions = { customPrompt?: string; appendSystemPrompt?: string };

/**
 * The agent this child runs as. Only the start of the two launch-owned prompt
 * parts counts, append first: in append mode customPrompt is the project's own
 * SYSTEM.md, which must not be able to name an agent.
 */
export function activeAgentName(options: PromptOptions | undefined): string | undefined {
  for (const part of [options?.appendSystemPrompt, options?.customPrompt]) {
    const match = part?.match(ACTIVE_AGENT);
    if (match?.index === 0 && match[1]) return unescapeXml(match[1]);
  }
  return undefined;
}

export function mentionsActiveAgent(systemPrompt: string | undefined): boolean {
  return ACTIVE_AGENT.test(systemPrompt ?? "");
}

export type BatchAgent = { agent: string; task?: unknown; cwd?: unknown };
type Step = { agent?: unknown; parallel?: unknown };

/** Agents named by a multi-agent `subagent` call, one entry per child. */
function stepAgents(steps: unknown): BatchAgent[] {
  if (!Array.isArray(steps)) return [];
  return steps.flatMap((step: Step | null) => {
    if (!step || typeof step !== "object") return [];
    const nested = Array.isArray(step.parallel) ? step.parallel : step.parallel ? [step.parallel] : [];
    const agent = typeof step.agent === "string" ? step.agent.trim() : "";
    return [...(agent ? [{ ...step, agent }] : []), ...stepAgents(nested)];
  });
}

export function batchAgents(input: Record<string, unknown> | undefined): BatchAgent[] {
  const options = input?.options as Record<string, unknown> | undefined;
  return [input?.tasks, input?.chain, options?.chain].flatMap(stepAgents);
}

/**
 * What a call is judged as: the call itself, and the agents it starts besides.
 * `Agent` deny and ask rules are also checked for each of those agents
 * (agentRules). Everything else, allow rules included, is decided on the call:
 * `tasks` and `chain` as the whole subagent tool, a launch offer as
 * `subagent_launch`. So `Agent(name)` allows a single start only.
 */
export function spawnTargets(target: CanonicalTarget, input: Record<string, unknown> | undefined): { call: CanonicalTarget; agents: CanonicalTarget[] } {
  if (target.piTool === LAUNCH_TOOL) {
    return { call: { spec: LAUNCH_TOOL, family: "other", tool: LAUNCH_TOOL, piTool: LAUNCH_TOOL }, agents: [target] };
  }
  if (refinesAgent(target.piTool, input)) {
    return { call: target, agents: [{ spec: `Agent(${REFINE_AGENT})`, family: "agent", tool: "Agent", piTool: REFINE_TOOL, agent: REFINE_AGENT }] };
  }
  const names = target.piTool === "subagent" ? new Set(batchAgents(input).map(({ agent }) => agent)) : [];
  return { call: target, agents: [...names].map((agent) => ({ ...target, agent, spec: `Agent(${agent})` })) };
}

/** The rules that count for an agent besides the call; bare `Agent` ones are checked on a `subagent` call itself. */
export function agentRules(rules: ParsedRule[], call: CanonicalTarget): ParsedRule[] {
  return rules.filter((rule) => rule.family === "agent" && rule.action !== "allow"
    && (rule.agentName !== undefined || call.piTool === LAUNCH_TOOL || call.piTool === REFINE_TOOL));
}

/**
 * Whether pi-subagents runs this launch inside the calling process, where the
 * child has only guard.ts (required.ts): never from the top level with
 * `forceTopLevelAsync`, otherwise the call's `async`, else the agent file's,
 * else `asyncByDefault`.
 */
export function runsForeground(async: unknown, agent: AgentOverrideInput, agentDir: string, topLevel: boolean): boolean {
  let config: { asyncByDefault?: unknown; forceTopLevelAsync?: unknown } | null = null;
  try {
    config = JSON.parse(readFileSync(join(agentDir, "extensions", "subagent", "config.json"), "utf8"));
  } catch {
    // no config: background is pi-subagents' default
  }
  if (topLevel && config?.forceTopLevelAsync === true) return false;
  if (typeof async === "boolean") return !async;
  const declared = agentDefinition(agent)?.fields["async"];
  if (declared === "true" || declared === "false") return declared === "false";
  return config?.asyncByDefault === false;
}

/** The first deny or ask rule that names an agent; bare `Agent` rules match without a name. */
export function namedAgentRule(rules: ParsedRule[]): ParsedRule | undefined {
  return rules.find((rule) => rule.family === "agent" && rule.agentName !== undefined && rule.action !== "allow");
}

export function foregroundReason(target: CanonicalTarget, modeLabel: string): string {
  return `Blocked by child permission policy: ${target.spec} would run in the foreground, inside this process. `
    + `An agent held to ${modeLabel} mode may run only in the background: `
    + `omit async or pass async: true (an agent file with async: false needs async: true). `
    + `In tasks and chain the call's async has no effect: set async: true in the agent file, or start the agent on its own.`;
}

export function unseenAgentsReason(rule: ParsedRule): string {
  return `Blocked by child permission policy: rule ${rule.spec} (from ${rule.sources[0] ?? "unknown source"}) names an agent, `
    + `and which agent this would start cannot be checked. Use subagent with agent and task, or with tasks, instead.`;
}
