/**
 * FS4 — pi-subagents child-side mode machinery (D8 inheritance).
 *
 * The parent injects its resolved permission-mode snapshot into the
 * `subagent` tool call's `input.extensionBindings` under the namespace
 * `pi-permissions/1`; pi-subagents encodes that field as the
 * `PI_SUBAGENT_EXTENSION_BINDINGS` env var in the spawned child process
 * (verified live 2026-08-28: readable at child extension load time — the
 * Step-0 probe in ~/.pi/tmp/fs4-step0/). Children read it once at startup
 * (snapshot semantics, never live-tracked).
 *
 * The parent's spawn policy (#23, `PI_PERMISSIONS_SPAWN_POLICY`, see spawn.ts)
 * is the second channel: it reaches children whose start carries no binding.
 *
 * Per-agent overrides (D8): `permissionMode` in the spawning agent's
 * definition-file frontmatter, or `children.agentModes` in pi-permissions
 * config, beat the mode of the parent's policy. The same resolver runs on both
 * sides, so overrides still work when the parent session does not run this
 * extension. A binding is an upper limit: no override makes the child looser
 * than its `mode`, or than the mode it names for the child's agent.
 *
 * Only when both channels are missing or undecodable does a child without an
 * override get the rules-on-bypass floor (the FS2 baseline).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getModeMeta, isValidMode, REMOVED_MODE, REMOVED_MODE_FALLBACK, REMOVED_MODE_MESSAGE, strictestMode } from "./modes.ts";
import type { PermissionMode } from "./modes.ts";
import type { CanonicalTarget, ParsedRule } from "./types.ts";
import { getPiAgentDir } from "./canonicalize.ts";
import { askRuleReason } from "./ask.ts";
import { realpathLenient } from "./safety.ts";

/** pi-subagents' per-spawn extension-bindings channel (Step-0 verified). */
export const EXTENSION_BINDINGS_ENV = "PI_SUBAGENT_EXTENSION_BINDINGS";
/** Older pi-subagents set this to the agent's name; 0.91 does not (see activeAgentName). */
export const CHILD_AGENT_ENV = "PI_SUBAGENT_CHILD_AGENT";
/** Our namespace in the extensionBindings channel (package.name/1 syntax). */
export const BINDINGS_NAMESPACE = "pi-permissions/1";

export type EnvLike = Record<string, string | undefined>;

/**
 * Decode the inherited mode from the extensionBindings env var.
 * Any decode/validation failure → undefined (caller falls to the floor).
 * The removed mode comes back verbatim; resolveChildMode replaces it.
 */
export function readInheritedMode(env: EnvLike = process.env): PermissionMode | undefined {
  const raw = env[EXTENSION_BINDINGS_ENV];
  if (!raw) return undefined;
  try {
    const decoded = JSON.parse(raw) as unknown;
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return undefined;
    const mode = (decoded as Record<string, unknown>)[BINDINGS_NAMESPACE];
    if (!mode || typeof mode !== "object" || Array.isArray(mode)) return undefined;
    const value = (mode as Record<string, unknown>)["mode"];
    return validModeOrUndefined(value);
  } catch {
    return undefined;
  }
}

/**
 * The mode the starting call resolved for each agent, by full name: an upper
 * bound for the child, whatever files it sees. pi-subagents keeps a child's
 * binding when the child is resumed, also after a restart or from a session
 * that took the run over, where no record of the start is left.
 */
export function readBoundModes(env: EnvLike = process.env): Record<string, PermissionMode> {
  try {
    const binding = (JSON.parse(env[EXTENSION_BINDINGS_ENV] ?? "null") as Record<string, { agents?: unknown } | null> | null)?.[BINDINGS_NAMESPACE];
    return configAgentModes({ agentModes: binding?.agents });
  } catch {
    return {};
  }
}

export interface AgentOverrideInput {
  /** Agent name from the spawn, or in a child from its system prompt. */
  agentName: string | undefined;
  /** A child looking itself up: its name is already the full one, so short names and aliases are other agents. */
  fullNameOnly?: boolean;
  cwd: string;
  /** pi-permissions `children` config key (loader `keys.children`). */
  children?: Record<string, unknown> | undefined;
  /** The pi-user file's own `children` (loader `userChildren`): a project's block replaces it in `children`. */
  userChildren?: Record<string, unknown> | undefined;
  /** Leave out what a project sets; see userOnly. */
  isUserOnly?: boolean;
  /** Injected for tests; defaults mirror pi-subagents' discovery layout. */
  home?: string;
  agentDir?: string;
  /** Extra dirs to scan FIRST (tests inject temp agent-definition dirs). */
  extraDirs?: string[];
  /** Agents folder of the installed pi-subagents (packageAgentsDir); default: its npm location. */
  builtinAgentsDir?: string | undefined;
  /** Shared by the lookups of one tool call, so each agent file is read once. */
  lookups?: Lookups | undefined;
  /** Default: the files on disk. self-edit.ts shows an edit here before it is made; use separate `lookups` then. */
  files?: AgentFiles;
}

/** How the lookups read agent files and folders. */
export type AgentFiles = {
  isDirectory(path: string): boolean;
  list(dir: string): string[];
  read(filePath: string): string;
};

export const FILES_ON_DISK: AgentFiles = {
  isDirectory,
  list: (dir) => readdirSync(dir),
  read: (filePath) => readFileSync(filePath, "utf8"),
};

export type Lookups = Map<string, unknown>;

/** The value found earlier under this key, else a new one. */
export function once<T>(lookups: Lookups | undefined, key: string, find: () => T): T {
  if (!lookups) return find();
  if (!lookups.has(key)) lookups.set(key, find());
  return lookups.get(key) as T;
}

/** The frontmatter of an agent file; undefined when it is missing or unreadable. */
export function readDefinition(filePath: string, { lookups, files = FILES_ON_DISK }: Pick<AgentOverrideInput, "lookups" | "files">): Record<string, string> | undefined {
  return once(lookups, `file ${filePath}`, () => {
    try {
      return parseFrontmatter(files.read(filePath));
    } catch {
      return undefined;
    }
  });
}

/** The agents folder of the pi-subagents package that the file which registered the `subagent` tool belongs to. */
export function packageAgentsDir(toolPath: string | undefined): string | undefined {
  for (let dir = dirname(toolPath ?? ""); dirname(dir) !== dir; dir = dirname(dir)) {
    try {
      const { name } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown };
      if (name === "pi-subagents") return join(dir, "agents");
    } catch {
      // no package.json here
    }
  }
  return undefined;
}

/** Per-agent mode maps merged by name, strictest entry first. */
export function strictestModes(...maps: Array<Record<string, PermissionMode> | undefined>): Record<string, PermissionMode> {
  const merged = new Map<string, PermissionMode>();
  for (const [name, mode] of maps.flatMap((map) => Object.entries(map ?? {}))) {
    merged.set(name, strictestMode(merged.get(name), mode)!);
  }
  return Object.fromEntries(merged);
}

/** Also passes the removed mode (#21): dropping it here would fall through to the bypass floor. */
export function validModeOrUndefined(value: unknown): PermissionMode | undefined {
  return isValidMode(value) || value === REMOVED_MODE ? value as PermissionMode : undefined;
}

/** The valid entries of `children.agentModes`. */
export function configAgentModes(children: Record<string, unknown> | undefined): Record<string, PermissionMode> {
  const map = children?.["agentModes"];
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  return Object.fromEntries(
    Object.entries(map).filter((entry): entry is [string, PermissionMode] => validModeOrUndefined(entry[1]) !== undefined),
  );
}

/**
 * Minimal frontmatter block parse → Record of top-level scalar keys.
 * CRLF files parse like LF ones. A trailing ` # comment` is dropped from
 * permissionMode only: pi-subagents keeps it in names and aliases, and those
 * must match the names it spawns.
 */
export function parseFrontmatter(content: string): Record<string, string> {
  const text = content.replace(/\r\n/g, "\n");
  if (!text.startsWith("---")) return {};
  const end = text.indexOf("\n---", 3);
  const block = end === -1 ? text.slice(3) : text.slice(3, end);
  const fields: Record<string, string> = {};
  const lines = block.split("\n");
  for (const [index, line] of lines.entries()) {
    const match = line.match(/^([A-Za-z][\w-]*):(.*)$/s);
    // A lone carriage return or a Unicode line end in the value: not a field.
    if (match && !/[\r\u2028\u2029]/.test(match[2]!.trimStart())) {
      const raw = match[2]!.trim();
      const value = match[1] === "permissionMode" || match[1] === "async" ? raw.replace(/\s#.*$/, "").trimEnd() : raw;
      // YAML-quoted scalars ("x" / 'x') — strip one matching layer.
      const quoted = value.match(/^(["'])([\s\S]*)\1$/);
      fields[match[1]!] = quoted ? quoted[2]!.trim() : value;
      // A block description: its text is not read, only whether there is some.
      if (match[1] === "description" && /^([>|]-?)?$/.test(raw)) {
        const next = lines.slice(index + 1).find((rest) => rest.trim() && (raw || !rest.trim().startsWith("#")));
        fields["description"] = /^\s/.test(next ?? "") ? "(block)" : "";
      }
    }
  }
  return fields;
}

/** pi-subagents' spelling of `package:`; empty without one, undefined when it is invalid. */
function normalizePackageName(value: string | undefined): string | undefined {
  if (!value) return "";
  const name = value.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9.-]/g, "").replace(/-+/g, "-").replace(/\.+/g, ".").replace(/(?:^[-.]+|[-.]+$)/g, "");
  return /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*$/.test(name) ? name : undefined;
}

/**
 * The names a definition file answers to, in pi-subagents' order of preference:
 * its full name (`package.name`), `name`, aliases. The file name is not one.
 * Undefined for a file pi-subagents skips: no `name`, no `description` or an
 * invalid package.
 */
export function definitionNames(fm: Record<string, string>): { full: string; local: string; aliases: string[] } | undefined {
  const local = fm["name"];
  if (!local || !fm["description"]) return undefined;
  const packageName = normalizePackageName(fm["package"]);
  if (packageName === undefined) return undefined;
  const aliases = (fm["aliases"] ?? fm["alias"] ?? "").split(",").map((a) => a.trim()).filter(Boolean);
  return { full: packageName ? `${packageName}.${local}` : local, local, aliases };
}

type SubagentSettings = { projectRootResolution?: unknown; disableBuiltins?: unknown; agentScanDirs?: unknown };

/** The `subagents` part of a settings.json. */
function subagentSettings(filePath: string): SubagentSettings | undefined {
  try {
    return (JSON.parse(readFileSync(filePath, "utf8")) as { subagents?: SubagentSettings } | null)?.subagents;
  } catch {
    return undefined; // no or unreadable settings
  }
}

/**
 * Whether a built-in agent's name or alias can be trusted to start that agent:
 * not when the built-in agents are turned off, nor when `agentScanDirs`, which
 * are not read here, can hold another agent of that name.
 */
function builtinsDecide(root: string | undefined, agentDir: string): boolean {
  const files = [join(agentDir, "settings.json"), ...(root ? [join(root, ".pi", "settings.json")] : [])];
  return files.map(subagentSettings).every((settings) => settings?.disableBuiltins !== true
    && !(Array.isArray(settings?.agentScanDirs) && settings.agentScanDirs.length > 0));
}

/**
 * pi-subagents' project root (findConfiguredProjectRoot): the nearest directory
 * with a `.pi` or `.agents`, or the git root when a project's settings ask for
 * it. The home directory is user configuration, never a project.
 */
function projectRoot(cwd: string, home: string, files: AgentFiles): string | undefined {
  const parents: string[] = [];
  for (let dir = cwd; dir !== home; dir = dirname(dir)) {
    parents.push(dir);
    if (dirname(dir) === dir) break;
  }
  const roots = parents.filter((dir) => files.isDirectory(join(dir, ".pi")) || files.isDirectory(join(dir, ".agents")));
  const policies = roots.map((root) => subagentSettings(join(root, ".pi", "settings.json"))?.projectRootResolution);
  const decides = policies.findIndex((policy) => policy === "nearest" || policy === "git-root");
  if (policies[decides] !== "git-root") return roots[0];
  const gitRoot = parents.find((dir) => existsSync(join(dir, ".git")));
  return roots.slice(decides).find((root) => root === gitRoot)
    ?? (existsSync(join(roots[decides]!, ".git")) ? roots[decides] : roots[0]);
}

/**
 * Agent-definition dirs in resolution order (project first — mirrors
 * pi-subagents' precedence where project definitions override user ones,
 * which override builtins). Project: `.pi/agents` (preferred) then legacy
 * `.agents` of the one project root. User: `~/.agents` (new) then `<agentDir>/agents` (legacy — honors
 * PI_CODING_AGENT_DIR). Builtin: the installed pi-subagents, where the caller
 * knows it and the settings leave its agents in place, else the shared npm
 * store copy.
 */
export function agentOverrideDirs(input: AgentOverrideInput): string[] {
  const home = input.home ?? homedir();
  const dirs: string[] = [];
  const push = (dir: string) => {
    if (!dirs.includes(dir)) dirs.push(dir);
  };

  for (const extra of input.extraDirs ?? []) push(extra);

  const files = input.files ?? FILES_ON_DISK;
  const root = projectRoot(input.cwd, home, files);
  if (root && !input.isUserOnly) {
    push(join(root, ".pi", "agents"));
    push(join(root, ".agents"));
  }

  push(join(home, ".agents"));
  const agentDir = getPiAgentDirSafe(input.agentDir);
  push(join(agentDir, "agents"));
  push(input.builtinAgentsDir && builtinsDecide(input.isUserOnly ? undefined : root, agentDir)
    ? input.builtinAgentsDir
    : join(agentDir, "npm", "node_modules", "pi-subagents", "agents"));

  return dirs.filter((d) => files.isDirectory(d));
}

export function getPiAgentDirSafe(explicit: string | undefined): string {
  if (explicit) return explicit;
  try {
    return getPiAgentDir();
  } catch {
    return join(homedir(), ".pi", "agent");
  }
}

export const PRUNED_DIRS = [".git", "node_modules", ".pi", "sync-backups"];

/** What makes a folder a project or repository of its own, whose agent files are not read from a folder above it. */
export const NESTED_MARKERS = [".git", ".pi", ".agents"];

export const isNestedProject = (dir: string): boolean => NESTED_MARKERS.some((marker) => existsSync(join(dir, marker)));

/**
 * Markdown files under an agent dir, nested ones included, as pi-subagents
 * finds them: without nested projects or repositories. A legacy `.agents` dir
 * also holds `skills/`, which are no agents.
 */
function definitionFiles(dir: string, files: AgentFiles, skipSkills = basename(dir) === ".agents", seen = new Set<string>()): string[] {
  try {
    const real = realpathLenient(dir);
    if (seen.has(real)) return [];
    seen.add(real);
    return files.list(dir).sort((a, b) => a.localeCompare(b)).flatMap((entry) => {
      const full = join(dir, entry);
      if (!files.isDirectory(full)) return entry.endsWith(".md") && !entry.endsWith(".chain.md") ? [full] : [];
      if (PRUNED_DIRS.includes(entry) || (skipSkills && entry.toLowerCase() === "skills")) return [];
      return isNestedProject(full) ? [] : definitionFiles(full, files, false, seen);
    });
  } catch {
    return []; // unreadable dir
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false; // broken or looping symlink: skip this entry, not the whole dir
  }
}

/**
 * The definition file pi-subagents would run for this name. An exact name in
 * any dir beats an alias in an earlier one; the first dir with a match is
 * authoritative, absent fields included; in one dir the last file wins.
 */
export function agentDefinition(
  input: AgentOverrideInput,
): { names: string[]; fields: Record<string, string>; filePath: string } | undefined {
  if (!input.agentName) return undefined;
  const wanted = input.agentName;
  const found = once(input.lookups, `${input.isUserOnly ? "user " : ""}agents ${input.cwd}`, () => agentOverrideDirs(input).flatMap((dir) => definitionFiles(dir, input.files ?? FILES_ON_DISK).reverse().flatMap((filePath) => {
    const fields = readDefinition(filePath, input);
    const names = fields && definitionNames(fields);
    return names ? [{ ...names, fields, filePath }] : [];
  })));
  const match = found.find(({ full }) => full === wanted)
    ?? (input.fullNameOnly ? undefined : found.find(({ local }) => local === wanted)
      ?? found.find(({ aliases }) => aliases.includes(wanted)));
  return match && { names: [...new Set([match.full, match.local, ...match.aliases])], fields: match.fields, filePath: match.filePath };
}

export type ResolveModeInput = AgentOverrideInput & {
  /** `children.agentModes` handed down by the parent (spawn policy). */
  policyModes?: Record<string, PermissionMode>;
  /** In a child: the mode its parent recorded when it started this agent (spawn policy). */
  recorded?: PermissionMode | undefined;
  /** In a child: the parent's own mode; a record that differs from it came from a mode set for the agent. */
  parentMode?: PermissionMode | undefined;
  /** In a child: short names and aliases the parent started this agent by (spawn policy). */
  startedAs?: string[];
  /** The mode an agent without its own one gets. */
  inherited?: PermissionMode | undefined;
  onRemoved?: (warning: string) => void;
  onIgnored?: (warning: string) => void;
};

/** The same lookup with the user's own settings and agent files alone. */
export function userOnly<TInput extends AgentOverrideInput>(input: TInput): TInput {
  return { ...input, isUserOnly: true, children: input.userChildren, policyModes: undefined, onRemoved: undefined };
}

/** Why a looser mode from a project file does not apply (#40). */
export function ignoredWarning(agentName: string | undefined, ignored: PermissionMode, limit: PermissionMode): string {
  return `agent ${agentName}: ${ignored} from project files is ignored, your own settings allow at most ${limit}. `
    + `To loosen it, set its mode in the pi-user permissions.json (agent dir) or in a user agent file`;
}

/** Replace the removed mode (#21) with its fallback, reporting where it came from. */
export function currentMode(mode: PermissionMode, source: string, onRemoved?: (warning: string) => void): PermissionMode {
  if (mode !== REMOVED_MODE) return mode;
  onRemoved?.(`${source}: ${REMOVED_MODE_MESSAGE}`);
  return REMOVED_MODE_FALLBACK;
}

/** The strictest `children.agentModes` entry, own or handed down, among these names. */
function configuredMode(input: ResolveModeInput, names: Array<string | undefined>): PermissionMode | undefined {
  const config = strictestModes(configAgentModes(input.children), input.policyModes);
  const name = names
    .filter((each): each is string => each !== undefined && Object.hasOwn(config, each))
    .reduce<string | undefined>((best, each) => (best !== undefined && strictestMode(config[best], config[each]) === config[best] ? best : each), undefined);
  return name === undefined ? undefined : currentMode(config[name]!, `children.agentModes.${name}`, input.onRemoved);
}

/**
 * Effective spawn-mode resolution (identical on parent and child side):
 * config `children.agentModes` for the name used or the agent's full name >
 * frontmatter `permissionMode` > inherited snapshot > rules-on-bypass floor. A
 * winning source that names the removed mode (#21) yields its fallback, and
 * `onRemoved` gets the warning.
 *
 * An entry for the agent's short name or an alias may be meant for another
 * agent, so it only tightens. In a child, such a name counts as the one used when
 * the parent started this agent by it.
 *
 * A child may see other files than its parent did (a worktree, another
 * project), so the mode the parent recorded for it also counts: the stricter of
 * the two, or the recorded one alone when it was set for this agent and the
 * child sees neither a mode nor a file for itself.
 */
export function lookUpMode(input: ResolveModeInput, definition = agentDefinition(input)): PermissionMode {
  const [full, ...others] = definition?.names ?? [];
  const recorded = input.recorded !== input.parentMode ? input.recorded : undefined;
  const used = [definition && input.fullNameOnly ? undefined : input.agentName, full, ...others.filter((name) => input.startedAs?.includes(name))];
  const byOtherName = configuredMode(input, others.filter((name) => !used.includes(name)));
  const frontmatter = validModeOrUndefined(definition?.fields["permissionMode"]);
  const own = configuredMode(input, used)
    ?? (frontmatter && currentMode(frontmatter, `permissionMode of agent ${input.agentName}`, input.onRemoved));
  if (recorded && !own && !definition) return recorded;
  const mode = own ?? currentMode(input.inherited ?? "bypassPermissions", "mode inherited from the parent session", input.onRemoved);
  return strictestMode(mode, byOtherName, input.recorded)!;
}

/**
 * The mode with the user's own settings alone. A project file that answers to
 * the name of one of the user's agents gets that agent's mode too: a child
 * cannot tell by which of its names it was started.
 */
function userMode(input: ResolveModeInput): PermissionMode {
  const startedAs = input.startedAs ?? (input.recorded && input.agentName ? [input.agentName] : []);
  const user = userOnly({ ...input, startedAs });
  const file = agentDefinition(input);
  const configured = configAgentModes(user.children);
  if (!file) return mayHoldUnreadAgent(input) ? unreadAgentMode(user, configured) : lookUpMode(user);
  if (file.filePath === agentDefinition(user)?.filePath) return lookUpMode(user);
  return strictestMode(...file.names.map((agentName) => {
    const definition = agentDefinition({ ...user, agentName, fullNameOnly: false });
    const isUsersAgent = definition !== undefined || Object.hasOwn(configured, agentName);
    return isUsersAgent || agentName === input.agentName ? lookUpMode({ ...user, agentName }, definition) : undefined;
  }))!;
}

/**
 * Whether the project can bring an agent that only pi-subagents reads: in a
 * form we do not parse, through its settings or packages, or through its own
 * package.json, which counts without a `.pi` folder too.
 */
function mayHoldUnreadAgent({ cwd, home = homedir(), files = FILES_ON_DISK }: AgentOverrideInput): boolean {
  if (projectRoot(cwd, home, files)) return true;
  try {
    const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { "pi-subagents"?: unknown; pi?: { subagents?: unknown } } | null;
    return Boolean(manifest?.["pi-subagents"] || manifest?.pi?.subagents);
  } catch {
    return false; // none, or pi-subagents cannot read it either
  }
}

/**
 * userMode for an agent whose file is not found: it may be a project's that
 * only pi-subagents reads. Its name may be one of the user's short names or
 * aliases, and so may what follows a package in it, unless the user set a mode
 * for the full name.
 */
function unreadAgentMode(user: ResolveModeInput, configured: Record<string, PermissionMode>): PermissionMode {
  const modeOf = (agentName: string | undefined) => lookUpMode({ ...user, agentName, fullNameOnly: false });
  const { agentName = "" } = user;
  const parts = agentName.split(".");
  const shortNames = Object.hasOwn(configured, agentName) ? [] : parts.slice(1).map((_, i) => parts.slice(i + 1).join("."));
  const isUsersAgent = (name: string) => Object.hasOwn(configured, name) || agentDefinition({ ...user, agentName: name, fullNameOnly: false }) !== undefined;
  return strictestMode(modeOf(user.agentName), ...shortNames.filter(isUsersAgent).map(modeOf))!;
}

/** lookUpMode, held to what the user's own settings alone give: a project can only tighten (#40). */
export function resolveChildMode(input: ResolveModeInput): PermissionMode {
  const merged = lookUpMode(input);
  const mode = strictestMode(merged, userMode(input))!;
  if (mode !== merged) input.onIgnored?.(ignoredWarning(input.agentName, merged, mode));
  return mode;
}

/** Reason when an ask-rule (or ask decision) fail-closes in a child. */
export function childAskReason(
  target: CanonicalTarget,
  matchedRule: ParsedRule | undefined,
): string {
  if (matchedRule) return askRuleReason(target, matchedRule);
  return `Permission required: ${target.spec} (ask decision; subagent sessions cannot prompt). `
    + `Surface this request to the parent session in your final result.`;
}

/** Reason when the inherited mode's baseline fail-closes in a child. */
export function childModeReason(target: CanonicalTarget, mode: PermissionMode, warning?: string): string {
  return `Blocked by child permission policy: ${target.spec} requires approval under the `
    + `parent session's ${getModeMeta(mode).label} mode (subagent sessions cannot prompt). `
    + (warning ? `Note: ${warning}. ` : "")
    + `Surface this request to the parent session in your final result.`;
}

/**
 * Merge our mode snapshot into a `subagent` tool-call input's
 * extensionBindings (parent-side injection). Preserves foreign namespaces;
 * our namespace is always overwritten (the model must not be able to
 * pre-grant itself a mode). `agents` holds the resolved mode of each agent the
 * call names; see readBoundModes. Never throws — spawn capability must not
 * depend on injection succeeding.
 */
export function injectModeBinding(
  input: Record<string, unknown> | undefined,
  mode: PermissionMode,
  agents: Record<string, PermissionMode> = {},
): void {
  if (!input || typeof input !== "object") return;
  try {
    const existing = input["extensionBindings"];
    const base = existing && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
    input["extensionBindings"] = { ...base, [BINDINGS_NAMESPACE]: { mode, ...(Object.keys(agents).length > 0 ? { agents } : {}) } };
  } catch {
    // frozen/sealed input — injection is best-effort
  }
}
