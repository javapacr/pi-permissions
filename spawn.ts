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
import { agentDefinition, configAgentModes, validModeOrUndefined, type AgentOverrideInput, type EnvLike } from "./child.ts";
import type { PermissionMode } from "./modes.ts";
import type { CanonicalTarget, ParsedRule } from "./types.ts";

export const SPAWN_POLICY_ENV = "PI_PERMISSIONS_SPAWN_POLICY";
/** pi-subagents' nested call that offers each workflow child to permission hooks. */
export const LAUNCH_TOOL = "subagent_launch";
export const WORKFLOW_TOOL = "subagent_workflow";

export type SpawnPolicy = {
  /** Process that published it. */
  pid: number;
  /** Mode children started from that process inherit. */
  mode: PermissionMode;
  /** The publisher's `children.agentModes`. */
  agentModes: Record<string, PermissionMode>;
  /** Modes of agents the publisher itself started that had their own; see ResolveModeInput. */
  spawnedModes?: Record<string, PermissionMode>;
  /** Set by a child: what it was itself handed, for siblings in the same runner. */
  upstream?: Handed | null;
};
type Handed = Pick<SpawnPolicy, "mode" | "spawnedModes">;

export function readSpawnPolicy(env: EnvLike = process.env): SpawnPolicy | undefined {
  try {
    const raw = JSON.parse(env[SPAWN_POLICY_ENV] ?? "null") as Partial<SpawnPolicy> | null;
    const mode = validModeOrUndefined(raw?.mode);
    if (!raw || !mode) return undefined;
    const agentModes = configAgentModes({ agentModes: raw.agentModes });
    const spawnedModes = configAgentModes({ agentModes: raw.spawnedModes });
    const handed = validModeOrUndefined(raw.upstream?.mode);
    const upstream = raw.upstream === undefined ? {} : {
      upstream: handed ? { mode: handed, spawnedModes: configAgentModes({ agentModes: raw.upstream?.spawnedModes }) } : null,
    };
    return { pid: Number(raw.pid), mode, agentModes, spawnedModes, ...upstream };
  } catch {
    return undefined;
  }
}

/** What this process was handed: a sibling child may already have published its own. */
export function handedPolicy(policy: SpawnPolicy | undefined): Handed | undefined {
  const own = policy?.pid === process.pid && policy.upstream !== undefined ? policy.upstream ?? undefined : policy;
  return own && { mode: own.mode, spawnedModes: own.spawnedModes };
}

export function publishSpawnPolicy(policy: Omit<SpawnPolicy, "pid">): void {
  process.env[SPAWN_POLICY_ENV] = JSON.stringify({ pid: process.pid, ...policy });
}

export function clearSpawnPolicy(): void {
  if (readSpawnPolicy()?.pid === process.pid) delete process.env[SPAWN_POLICY_ENV];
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

/** One target per agent a call starts; every other call keeps its single target. */
export function spawnTargets(target: CanonicalTarget, input: Record<string, unknown> | undefined): CanonicalTarget[] {
  // An offer that also runs shell commands (gate, acceptance) needs more than an Agent allow rule or
  // an approved `tasks` call, neither of which showed them: it is judged as the tool itself too.
  if (target.piTool === LAUNCH_TOOL && Array.isArray(input?.commands) && input.commands.length > 0) {
    return [target, { spec: LAUNCH_TOOL, family: "other", tool: LAUNCH_TOOL, piTool: LAUNCH_TOOL }];
  }
  if (target.piTool !== "subagent") return [target];
  const names = new Set([...(target.agent ? [target.agent] : []), ...batchAgents(input).map(({ agent }) => agent)]);
  if (names.size === 0) return [target];
  return [...names].map((agent) => ({ ...target, agent, spec: `Agent(${agent})` }));
}

/**
 * Whether pi-subagents runs this launch inside the calling process, where it
 * loads no permission extension: never from the top level with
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
  return `Blocked by child permission policy: ${target.spec} would run in the foreground, inside this process, `
    + `where its ${modeLabel} mode cannot be enforced. Run it in the background: `
    + `omit async or pass async: true (an agent file with async: false needs async: true).`;
}

export function unseenAgentsReason(rule: ParsedRule): string {
  return `Blocked by child permission policy: rule ${rule.spec} (from ${rule.sources[0] ?? "unknown source"}) names an agent, `
    + `and which agent this would start cannot be checked. Use subagent with agent and task, or with tasks, instead.`;
}
