/**
 * Role modes (intent I1–I12): a shared role engine with exactly two built-in
 * presets — `ideation` and `team-lead` (D11). A role is a permission mode
 * whose baseline is `default` (I6) plus four allowlists (tools, skills,
 * prompt templates, subagents) that are applied ONLY in a session's first
 * system message — never as mid-conversation deltas (D5, cache safety).
 *
 * - ideation is launch-only (D12): entered by launching a fresh pi with
 *   native flags (`--tools`, `--no-skills --skill`, `--no-prompt-templates
 *   --prompt-template`) plus `--permission-mode ideation --permission-agents`.
 * - team-lead is entered in-session (D13/D14): a clean newSession seeded
 *   with a model-written summary; never launchable.
 *
 * Config: `roles: { ideation: {…}, "team-lead": {…} }` in any pi permissions
 * file — each list set there REPLACES the built-in default (I8).
 */

export type RoleId = "ideation" | "team-lead";

export interface RolePreset {
  /** Tool-name allowlist; entries may end in `*` (prefix glob). */
  tools: string[];
  /** Skill-name allowlist. */
  skills: string[];
  /** Prompt-template-name allowlist. */
  prompts: string[];
  /** Subagent-name allowlist (`*` = any). */
  agents: string[];
  /** Modes the launch tool may open sessions in (from this role). */
  launchModes: string[];
  /** Framing message delivered on the role session's first turn. */
  framing: string;
}

export const ROLE_IDS: readonly RoleId[] = ["ideation", "team-lead"];

export function isRoleMode(mode: unknown): mode is RoleId {
  return mode === "ideation" || mode === "team-lead";
}

/** Read-only code-intel + memory tools shared by both presets. */
const READ_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "ask_user_question",
  "todo",
  "plan_save",
  "plan_submit",
  "annotate",
  "mcp",
  "mcpScript",
  "mempalace*",
  "symbol_search",
  "project_report",
  "module_report",
  "read_symbol",
  "read_enclosing",
  "effective_config",
];

export const IDEATION_FRAMING = `[IDEATION MODE]
You are in ideation mode: explore, question, and shape ideas — do not build.
- Your tools are read-only (plus research, memory, and planning-doc tools). You cannot edit files or run shell commands.
- Use the allowed advisory/research subagents (researcher, scout, oracle, devils-advocate, architect, pm, planner, context-builder, and the personal consultants) to gather facts and stress-test ideas.
- Grill the user on goals, options, and trade-offs; converge on decisions.
- Persist anything worth keeping before the session ends (plan_save / annotate / a MemPalace drawer) — this session's context is not carried anywhere.`;

export const TEAM_LEAD_FRAMING = `[TEAM-LEAD MODE]
You are the team lead: an orchestrator and decision maker. You get work done through OTHER pi sessions, not by doing it yourself.
- Break work into isolated units and open a pi session per unit with the \`open_session\` tool (optionally cutting a worktree via its \`branch\` argument), choosing the mode each session starts in.
- Coordinate with those sessions over intercom (send / ask / reply / list). An ask reply IS the result — never sleep-and-poll.
- You do not spawn subagents or councils; all delegated work runs in its own pane session.
- No-edit discipline: do not write or edit work surfaces (repos, code, settings, skills). Your only writable surface is the ledger under \`.pi/docs/**\` (plans, statuses, verdicts), plus diary and todo.
- Decide, verify reports against evidence (commands, exit codes, commit hashes), and relay decisions that need the user.`;

export const BUILT_IN_ROLES: Record<RoleId, RolePreset> = {
  ideation: {
    tools: [
      ...READ_TOOLS,
      "web_*",
      "fetch*",
      "subagent",
      "subagents_enable",
      "subagent_supervisor",
      "bg_wait",
    ],
    skills: [
      "grilling",
      "council-mode",
      "mempalace-recall",
      "dispatch-patterns",
      "pi-subagents",
      "capture-intent",
      "find-skills",
    ],
    prompts: [],
    agents: [
      "researcher",
      "scout",
      "oracle",
      "devils-advocate",
      "architect",
      "pm",
      "planner",
      "context-builder",
      "hyprspace",
      "pi-models",
      "pi-subagents",
      "vision",
    ],
    launchModes: [],
    framing: IDEATION_FRAMING,
  },
  "team-lead": {
    tools: [...READ_TOOLS, "write", "edit", "bash", "intercom", "open_session"],
    skills: ["pi-intercom", "herdr", "isolate", "dispatch-patterns", "grilling"],
    prompts: [],
    agents: [],
    launchModes: ["default", "acceptEdits", "production-support", "ideation"],
    framing: TEAM_LEAD_FRAMING,
  },
};

/** Modes the launch tool accepts from a non-role session (team-lead is never launchable). */
export const DEFAULT_LAUNCH_MODES = ["default", "acceptEdits", "production-support", "ideation", "bypassPermissions"];

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export type RolesConfig = Record<string, unknown> | undefined;

/**
 * Effective preset: each list set in `roles.<id>` REPLACES the default
 * (an explicit empty list is honored — "allow nothing"). `framing` may be
 * inline text; `framingText` is resolved by the caller when it is a path.
 */
export function resolveRolePreset(role: RoleId, config: RolesConfig, framingOverride?: string): RolePreset {
  const base = BUILT_IN_ROLES[role];
  const raw = config?.[role];
  const block = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const launchModes = (stringList(block.launchModes) ?? base.launchModes).filter((m) => m !== "team-lead");
  return {
    tools: stringList(block.tools) ?? base.tools,
    skills: stringList(block.skills) ?? base.skills,
    prompts: stringList(block.prompts) ?? base.prompts,
    agents: stringList(block.agents) ?? base.agents,
    launchModes,
    framing: framingOverride ?? base.framing,
  };
}

/** `name` matches an allowlist entry: exact, `*` (any), or `prefix*`. */
export function matchesAllowlist(name: string, list: readonly string[]): boolean {
  return list.some((entry) => {
    if (entry === "*") return true;
    if (entry.endsWith("*")) return name.startsWith(entry.slice(0, -1));
    return entry === name;
  });
}

/** Expand an allowlist (with globs) against the concrete names available. */
export function expandAllowlist(list: readonly string[], available: readonly string[]): string[] {
  return available.filter((name) => matchesAllowlist(name, list));
}

/**
 * D17 narrowing: a requested list may only NARROW the preset — every
 * requested name must itself match the preset; the rest are dropped and
 * reported. No request = the preset as-is.
 */
export function narrowList(
  preset: readonly string[],
  requested: readonly string[] | undefined,
): { list: string[]; rejected: string[] } {
  if (!requested) return { list: [...preset], rejected: [] };
  const list: string[] = [];
  const rejected: string[] = [];
  for (const name of requested) {
    if (matchesAllowlist(name, preset)) list.push(name);
    else rejected.push(name);
  }
  return { list, rejected };
}

/** Shell-quote one argument (POSIX single quotes). */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\-./:=@,+%]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface LaunchCommandSpec {
  mode: string;
  /** Session display name (`--name`). */
  name?: string;
  /** Concrete tool names (already expanded) — omitted = no `--tools` flag. */
  tools?: string[];
  /** Absolute SKILL.md/dir paths — defined (even empty) = `--no-skills` + `--skill`s. */
  skillPaths?: string[];
  /** Absolute template paths — defined (even empty) = `--no-prompt-templates` + templates. */
  promptPaths?: string[];
  /** Subagent names — defined = `--permission-agents`. */
  agents?: string[];
  /** `PI_CODING_AGENT_DIR` to pin the profile. */
  agentDir?: string;
  /** Extension files to load with `-e` (propagates a non-installed pi-permissions). */
  extensionPaths?: string[];
  /** File delivered as the first message via `@file`. */
  briefFile?: string;
  /** pi binary (default `pi`). */
  piBin?: string;
}

/** Build the shell command line that launches a pi session in `mode` (I12). */
export function buildLaunchCommand(spec: LaunchCommandSpec): string {
  const parts: string[] = [];
  if (spec.agentDir) parts.push(`PI_CODING_AGENT_DIR=${shellQuote(spec.agentDir)}`);
  parts.push(spec.piBin ?? "pi");
  for (const ext of spec.extensionPaths ?? []) parts.push("-e", shellQuote(ext));
  if (spec.name) parts.push("--name", shellQuote(spec.name));
  parts.push("--permission-mode", shellQuote(spec.mode));
  if (spec.tools) parts.push("--tools", shellQuote(spec.tools.join(",")));
  if (spec.skillPaths) {
    parts.push("--no-skills");
    for (const p of spec.skillPaths) parts.push("--skill", shellQuote(p));
  }
  if (spec.promptPaths) {
    parts.push("--no-prompt-templates");
    for (const p of spec.promptPaths) parts.push("--prompt-template", shellQuote(p));
  }
  if (spec.agents) parts.push("--permission-agents", shellQuote(spec.agents.length > 0 ? spec.agents.join(",") : "-"));
  if (spec.briefFile) parts.push(shellQuote(`@${spec.briefFile}`));
  return parts.join(" ");
}

/** Parse the `--permission-agents` flag value (`-` = none). */
export function parseAgentsFlag(value: unknown): string[] | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (value.trim() === "-") return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Custom session entry that carries the mode across a newSession switch (I11). */
export const MODE_CARRIER_TYPE = "pi-permissions-mode";

export interface ModeCarrier {
  mode: string;
  /** Mode active before entering a role (exit target). */
  previousMode?: string;
  /** Active tool set to restore when leaving a role. */
  restoreTools?: string[];
  /** First-turn message for the new session (framing + summary). */
  handoff?: string;
}

export const SUMMARY_SYSTEM_PROMPT = `You write handoff briefs. Summarize the conversation below into a compact brief for a fresh session that continues the work. Use these sections, terse bullets, no preamble:
## Goal
## Decisions
## Open work
## Repos / worktrees / sessions
## Notes
Keep concrete identifiers (paths, branches, session ids, commit hashes). Omit tool noise.`;

/** Flatten session entries into a plain transcript for summarization (tail-truncated). */
export function transcriptForSummary(entries: readonly unknown[], maxChars = 60_000): string {
  const lines: string[] = [];
  for (const entry of entries) {
    const e = entry as { type?: string; message?: { role?: string; content?: unknown } };
    if (e?.type !== "message" || !e.message) continue;
    const role = e.message.role;
    if (role !== "user" && role !== "assistant" && role !== "custom") continue;
    const text = contentText(e.message.content);
    if (text.trim()) lines.push(`### ${role}\n${text.trim()}`);
  }
  const joined = lines.join("\n\n");
  return joined.length > maxChars ? `…(earlier conversation truncated)…\n${joined.slice(-maxChars)}` : joined;
}

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && (part as { type?: string }).type === "text" ? String((part as { text?: unknown }).text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

/** True when the branch holds at least one assistant message (a model request was sent). */
export function hasModelTurns(entries: readonly unknown[]): boolean {
  return entries.some((entry) => {
    const e = entry as { type?: string; message?: { role?: string } };
    return e?.type === "message" && e.message?.role === "assistant";
  });
}
