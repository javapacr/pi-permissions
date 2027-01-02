/**
 * The per-agent mode lookup used before #23. It finds modes that pi-subagents'
 * own choice of agent file (agentDefinition) does not lead to: a file without
 * `name` or `description`, a file matched by its file name, and the agent
 * folders of every parent directory. People rely on such files to hold an agent
 * to a strict mode, so what this finds still counts, but it can only tighten.
 */

import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { configAgentModes, currentMode, FILES_ON_DISK, getPiAgentDirSafe, ignoredWarning, once, readDefinition, userOnly, validModeOrUndefined, type AgentFiles, type AgentOverrideInput, type ResolveModeInput } from "./child.ts";
import { strictestMode, type PermissionMode } from "./modes.ts";

export function agentDirs(input: AgentOverrideInput): string[] {
  const home = input.home ?? homedir();
  const agentDir = getPiAgentDirSafe(input.agentDir);
  const dirs: string[] = [];
  for (let dir = input.cwd; ; dir = dirname(dir)) {
    if (!input.isUserOnly || dir === home) dirs.push(join(dir, ".pi", "agents"), join(dir, ".agents"));
    if (dir === home || dirname(dir) === dir) break;
  }
  dirs.push(join(home, ".agents"), join(agentDir, "agents"), join(agentDir, "npm", "node_modules", "pi-subagents", "agents"));
  return [...new Set(dirs)].filter((input.files ?? FILES_ON_DISK).isDirectory);
}

function definitionEntries(dir: string, files: AgentFiles = FILES_ON_DISK): string[] {
  try {
    return files.list(dir).filter((entry) => entry.toLowerCase().endsWith(".md"));
  } catch {
    return []; // unreadable dir
  }
}

/** Every name this lookup matches an agent file by. */
export function pinNames(entry: string, fields: Record<string, string>): Array<string | undefined> {
  const aliases = (fields["aliases"] ?? fields["alias"] ?? "").split(",").map((alias) => alias.trim());
  return [basename(entry).replace(/\.md$/i, ""), fields["name"], ...aliases];
}

function filePin(input: AgentOverrideInput, agentName: string): PermissionMode | undefined {
  const dirs = once(input.lookups, `${input.isUserOnly ? "user " : ""}earlier ${input.cwd}`, () => agentDirs(input).map((dir) => ({ dir, entries: definitionEntries(dir, input.files) })));
  for (const { dir, entries } of dirs) {
    for (const entry of new Set([`${agentName}.md`, ...entries])) {
      const fields = readDefinition(join(dir, entry), input);
      if (!fields) continue; // missing or unreadable file
      // The first matching file decides, also when it sets no mode.
      if (pinNames(entry, fields).includes(agentName)) return validModeOrUndefined(fields["permissionMode"]);
    }
  }
  return undefined;
}

type PinInput = AgentOverrideInput & Pick<ResolveModeInput, "inherited" | "onRemoved" | "onIgnored">;

/** The mode set for exactly this name in config, else in the first file that matches it; undefined when none is. */
export function lookUpPin(input: PinInput): PermissionMode | undefined {
  const { agentName } = input;
  if (!agentName) return undefined;
  const config = configAgentModes(input.children);
  const configured = Object.hasOwn(config, agentName) ? config[agentName] : undefined;
  if (configured) return currentMode(configured, `children.agentModes.${agentName}`, input.onRemoved);
  const pinned = filePin(input, agentName);
  return pinned && currentMode(pinned, `permissionMode of agent ${agentName}`, input.onRemoved);
}

/**
 * lookUpPin, held to what the user's own settings alone give: a project can only
 * tighten (#40). `inherited`: the mode the agent has without a pin.
 */
export function earlierPin(input: PinInput): PermissionMode | undefined {
  const merged = lookUpPin(input);
  const pin = strictestMode(merged, lookUpPin(userOnly(input)));
  const unlimited = strictestMode(merged, input.inherited ?? "bypassPermissions")!;
  const limited = strictestMode(unlimited, pin)!;
  if (limited !== unlimited) input.onIgnored?.(ignoredWarning(input.agentName, unlimited, limited));
  return pin;
}

/** Whether the user set a mode for this name, and no project file without one hides it. */
export function isPinnedByUser(input: PinInput): boolean {
  return lookUpPin(userOnly(input)) !== undefined && lookUpPin(input) !== undefined;
}
