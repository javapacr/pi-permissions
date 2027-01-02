/**
 * Mode definitions (FS2, D1/D4): the 3-mode set — plan mode deleted
 * (stays with pi-plan-tools/plannotator); custom modes deleted with the
 * zackify legacy config reader (no config surface carries them; D6 keys are
 * defaultMode/protectedPaths/children).
 *
 * Skeleton pieces (Shift+Tab cycling, mode labels/status) are ported from
 * @zackify/pi-claude-permissions v1.0.6 (MIT, © 2026 Zach); see NOTICE.
 */

export type PermissionMode = string;

export interface ModeDefinition {
 id: PermissionMode;
 label: string;
 description: string;
 status: string;
}

export const DEFAULT_MODE: PermissionMode = "bypassPermissions";

export const BUILT_IN_MODES: ModeDefinition[] = [
 {
  id: "default",
  label: "Default",
  description: "Ask before non-read tools; reads free",
  status: "⏵",
 },
 {
  id: "acceptEdits",
  label: "Accept Edits",
  description: "Allow write/edit silently; confirm the rest",
  status: "⏵⏵",
 },
 {
  id: "bypassPermissions",
  label: "Bypass Permissions",
  description: "Allow everything except deny/ask rules and the safety floor",
  status: "⏭",
 },
];

/** Shift+Tab cycle order (D1): default → acceptEdits → bypass. */
export const SHIFT_TAB_ORDER: PermissionMode[] = [
 "default",
 "acceptEdits",
 "bypassPermissions",
];

/** Removed mode (#21); old configs naming it get REMOVED_MODE_FALLBACK plus a warning. */
export const REMOVED_MODE = "production-support";
/** Prompting mode: falling back to DEFAULT_MODE (bypass) would loosen such a config. */
export const REMOVED_MODE_FALLBACK: PermissionMode = "default";

/** About the config value, not the session: another scope or flag may still win. */
export const REMOVED_MODE_MESSAGE = `${REMOVED_MODE} mode was removed — treated as ${REMOVED_MODE_FALLBACK}`;

export function stringOrUndefined(value: unknown): string | undefined {
 return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function stringArrayOrUndefined(value: unknown): string[] | undefined {
 if (!Array.isArray(value)) return;
 const strings = value.filter(
  (item): item is string => typeof item === "string" && item.length > 0,
 );
 return strings.length > 0 ? strings : undefined;
}

/** True when `mode` is one of the 3 built-in modes. */
export function isValidMode(mode: unknown): mode is PermissionMode {
 return typeof mode === "string" && BUILT_IN_MODES.some((m) => m.id === mode);
}

/** Unknown/absent mode → fallback (never throws; plan/custom modes are gone). */
export function normalizeMode(
 mode: unknown,
 fallback: PermissionMode = DEFAULT_MODE,
): PermissionMode {
 return isValidMode(mode) ? mode : fallback;
}

/** Loosest last; the removed mode ranks with its fallback. */
const STRICTNESS: PermissionMode[] = [REMOVED_MODE, "default", "acceptEdits", "bypassPermissions"];

/** The strictest of the given modes; undefined when none is given. */
export function strictestMode(...modes: Array<PermissionMode | undefined>): PermissionMode | undefined {
 return modes
  .filter((mode): mode is PermissionMode => mode !== undefined)
  .sort((a, b) => STRICTNESS.indexOf(a) - STRICTNESS.indexOf(b))[0];
}

export function getModeMeta(mode: PermissionMode): ModeDefinition {
 return (
  BUILT_IN_MODES.find((m) => m.id === mode) ??
  BUILT_IN_MODES.find((m) => m.id === DEFAULT_MODE)!
 );
}
