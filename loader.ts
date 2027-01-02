/**
 * Pi rule loader (FS1, decisions D3/D6/D7).
 *
 * Bundled defaults (`pi-defaults`, lowest) plus three pi scopes, union + dedupe, per-source provenance retained:
 * `<agentDir>/permissions.json` (user; agentDir honors PI_CODING_AGENT_DIR —
 * fixes FS0's hardcoded-path caveat), `<cwd>/.pi/permissions.json` (project),
 * `<cwd>/.pi/permissions.local.json` (local).
 *
 * Evaluation is order-independent (deny anywhere beats allow anywhere; ask
 * beats allow — enforced by the evaluator); scope order below affects display
 * and first-match reporting only. Pi files may carry config keys
 * (defaultMode, protectedPaths, children) —
 * parsed and exposed, not acted on until FS2+.
 *
 * Also hosted the FS0 zackify-legacy config reader until FS2 deleted it
 * (the mode engine now loads through loadRules alone).
 *
 * All file paths injectable for tests; real defaults resolve at runtime.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Floor, FloorPattern, LoadedConfig, ParsedRule, PiConfigKeys, PiScope, RuleAction, RuleIssue, UseDefaults } from "./types.ts";
import { parseRuleSpec } from "./rules/parse.ts";
import { getPiAgentDir } from "./canonicalize.ts";
import { BUNDLED_DEFAULTS, BUNDLED_DEFAULTS_FILE, BUNDLED_FLOOR } from "./defaults.ts";
import { DEFAULT_MODE, isValidMode, normalizeMode, REMOVED_MODE, REMOVED_MODE_FALLBACK, REMOVED_MODE_MESSAGE, strictestMode, stringOrUndefined } from "./modes.ts";
import type { PermissionMode } from "./modes.ts";

export type LoaderPaths = {
	piUser?: string;
	piProject?: string;
	piLocal?: string;
	home?: string;
	cwd?: string;
};

export function defaultLoaderPaths(cwd: string = process.cwd()): Required<LoaderPaths> {
	const home = homedir();
	const agentDir = getPiAgentDir();
	return {
		piUser: join(agentDir, "permissions.json"),
		piProject: join(resolve(cwd), ".pi", "permissions.json"),
		piLocal: join(resolve(cwd), ".pi", "permissions.local.json"),
		home,
		cwd: resolve(cwd),
	};
}

type ScopeSpec = {
	scope: PiScope;
	file: string;
	/** Anchor directory for `/path` rules in this scope. */
	anchorDir: string;
};

type ParsedScope = { rules: ParsedRule[]; issues: RuleIssue[]; keys?: PiConfigKeys; floor?: Floor };

/** A scope file read: its parsed root, or a ready result (unreadable/unparsable), or absent. */
type ScopeFile =
	| { kind: "root"; root: Record<string, unknown> }
	| { kind: "failed"; parsed: ParsedScope }
	| { kind: "absent" };

const BOTH_ON: UseDefaults = { rules: true, floor: true };

/** Load and merge the bundled defaults plus all three pi scopes. Never throws for missing/broken pi files. */
export async function loadRules(paths?: LoaderPaths): Promise<LoadedConfig> {
	const p = { ...defaultLoaderPaths(paths?.cwd), ...paths } as Required<LoaderPaths>;
	const ctx = { home: p.home, cwd: p.cwd };

	const fileScopes: ScopeSpec[] = [
		{ scope: "pi-user", file: p.piUser, anchorDir: p.home },
		{ scope: "pi-project", file: p.piProject, anchorDir: p.cwd },
		{ scope: "pi-local", file: p.piLocal, anchorDir: p.cwd },
	];
	const files = new Map<PiScope, ScopeFile>();
	for (const scopeSpec of fileScopes) files.set(scopeSpec.scope, await readScopeFile(scopeSpec.file));

	// D11: useDefaults comes from the pi-user file alone, resolved before any scope is built.
	const userFile = files.get("pi-user")!;
	const resolved = resolveUseDefaults(userFile.kind === "root" ? userFile.root.useDefaults : undefined);

	const rules: ParsedRule[] = [];
	const issues: RuleIssue[] = [];
	const sources: Array<{ file: string; scope: PiScope }> = [];
	const keys: PiConfigKeys = {};
	const floor = emptyFloor();

	const absorb = (scopeSpec: ScopeSpec, parsed: ParsedScope) => {
		sources.push({ file: scopeSpec.file, scope: scopeSpec.scope });
		issues.push(...parsed.issues);
		for (const rule of parsed.rules) {
			const existing = rules.find((r) => r.action === rule.action && r.spec === rule.spec);
			if (existing) existing.sources.push(scopeSpec.file);
			else rules.push({ ...rule, sources: [scopeSpec.file] });
		}
		if (parsed.keys) mergeKeys(keys, parsed.keys);
		if (parsed.floor) mergeFloor(floor, parsed.floor);
	};

	// D11/D15: pi-defaults is built from the static import; its rules count iff `rules` is on,
	// its floor keys iff `floor` is on. It is listed in `sources` when its rules count.
	if (resolved.useDefaults.rules) {
		const defaultsScope: ScopeSpec = { scope: "pi-defaults", file: BUNDLED_DEFAULTS_FILE, anchorDir: dirname(BUNDLED_DEFAULTS_FILE) };
		const parsed = parseRoot(BUNDLED_DEFAULTS, defaultsScope, ctx);
		absorb(defaultsScope, resolved.useDefaults.floor ? parsed : { ...parsed, floor: undefined });
	} else if (resolved.useDefaults.floor) {
		mergeFloor(floor, BUNDLED_FLOOR);
	}

	let userMode = DEFAULT_MODE;
	let userChildren: LoadedConfig["userChildren"];
	for (const scopeSpec of fileScopes) {
		const file = files.get(scopeSpec.scope)!;
		if (file.kind === "absent") continue;
		const parsed = file.kind === "failed" ? file.parsed : parseRoot(file.root, scopeSpec, ctx);
		if (scopeSpec.scope === "pi-user") {
			parsed.issues.push(...resolved.issues.map((issue) => ({ ...issue, file: scopeSpec.file })));
			userMode = normalizeMode(parsed.keys?.defaultMode);
			userChildren = parsed.keys?.children;
		} else if (file.kind === "root" && file.root.useDefaults !== undefined) {
			parsed.issues.push({
				spec: "useDefaults",
				action: "allow",
				file: scopeSpec.file,
				message: `useDefaults is ignored in ${scopeSpec.scope} — set it in the pi-user permissions.json (agent dir)`,
			});
		}
		if (scopeSpec.scope !== "pi-user" && file.kind === "root") dropLooserDefaultMode(file.root, parsed, userMode, scopeSpec.file);
		absorb(scopeSpec, parsed);
	}

	return { rules, issues, sources, keys, userChildren, floor, useDefaults: resolved.useDefaults };
}

/** D10: `false` = both off; `true`/absent = both on; object = per switch, a missing key is on. */
function resolveUseDefaults(value: unknown): { useDefaults: UseDefaults; issues: RuleIssue[] } {
	if (value === undefined || value === true) return { useDefaults: { ...BOTH_ON }, issues: [] };
	if (value === false) return { useDefaults: { rules: false, floor: false }, issues: [] };
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		const obj = value as Record<string, unknown>;
		const valid = Object.entries(obj).every(([key, entry]) => (key === "rules" || key === "floor") && typeof entry === "boolean");
		if (valid) return { useDefaults: { rules: obj.rules !== false, floor: obj.floor !== false }, issues: [] };
	}
	return {
		useDefaults: { ...BOTH_ON },
		issues: [{
			spec: "useDefaults",
			action: "allow",
			message: `useDefaults must be a boolean or {"rules"?: boolean, "floor"?: boolean} — defaults stay on`,
		}],
	};
}

async function readScopeFile(file: string): Promise<ScopeFile> {
	let text: string;
	try {
		text = await readFile(file, "utf-8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { kind: "absent" }; // absent scope — the normal case
		// R6 (review): unreadable ≠ absent — surface it, never silently drop.
		return {
			kind: "failed",
			parsed: {
				rules: [],
				issues: [{ spec: "<scope>", action: "allow", file, message: `unreadable (${code ?? "error"}) — rules from this file were NOT loaded` }],
			},
		};
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (err) {
		// R6 (review): unparsable JSON used to be indistinguishable from a
		// missing file — every rule in the scope (including denies) silently
		// vanished. Now it counts as an issue: ⚠N in the status slot + the
		// 🩺 Invalid-specs section, while the OTHER scopes still load.
		return {
			kind: "failed",
			parsed: {
				rules: [],
				issues: [{ spec: "<scope>", action: "allow", file, message: `unparsable JSON (${err instanceof Error ? err.message : String(err)}) — rules from this file were NOT loaded` }],
			},
		};
	}
	if (!raw || typeof raw !== "object") return { kind: "absent" };
	return { kind: "root", root: raw as Record<string, unknown> };
}

/** Parse one scope's root object (a pi file or the bundled defaults) into rules, issues and keys. */
function parseRoot(
	root: Record<string, unknown>,
	scopeSpec: ScopeSpec,
	ctx: { home: string; cwd: string },
): ParsedScope {
	const rootRecord = root;
	const permsBlock = rootRecord.permissions && typeof rootRecord.permissions === "object"
		? (rootRecord.permissions as Record<string, unknown>)
		: rootRecord; // tolerate top-level arrays

	const rules: ParsedRule[] = [];
	const issues: RuleIssue[] = [];
	for (const action of ["allow", "deny", "ask"] as RuleAction[]) {
		const list = permsBlock[action];
		if (list === undefined) continue;
		if (!Array.isArray(list)) {
			issues.push({ spec: `<${action}>`, action, file: scopeSpec.file, message: `${action} is not an array` });
			continue;
		}
		for (const entry of list) {
			if (typeof entry !== "string") {
				issues.push({ spec: String(entry), action, file: scopeSpec.file, message: "rule entry is not a string" });
				continue;
			}
			const outcome = parseRuleSpec(entry, action, {
				home: ctx.home,
				anchorDir: scopeSpec.anchorDir,
				cwd: ctx.cwd,
			});
			if (outcome.ok) rules.push(outcome.rule);
			else issues.push({ ...outcome.issue, file: scopeSpec.file });
		}
	}

	const floorOutcome = parseFloor(rootRecord, { strict: false }, scopeSpec.file);
	issues.push(...floorOutcome.issues);

	const keys = extractPiKeys(rootRecord);
	issues.push(...replaceRemovedConfig(rootRecord, keys, scopeSpec.file));

	return { rules, issues, keys, floor: floorOutcome.floor };
}

/** Pi-file config keys (D6) — parsed, exposed, not acted on until FS2+. */
function extractPiKeys(root: Record<string, unknown>): PiConfigKeys {
	const keys: PiConfigKeys = {};
	const mode = stringOrUndefined(root.defaultMode);
	if (mode) keys.defaultMode = mode;
	if (root.children && typeof root.children === "object") {
		keys.children = root.children as Record<string, unknown>;
	}
	return Object.keys(keys).length > 0 ? keys : {};
}

/** Old configs (#21): defaultMode becomes the fallback mode, the mode's key is ignored; each use warns. */
function replaceRemovedConfig(root: Record<string, unknown>, keys: PiConfigKeys, file: string): RuleIssue[] {
	const issues: RuleIssue[] = [];
	const warn = (spec: string, message: string) => issues.push({ spec, action: "allow", file, message, warn: true });

	if (keys.defaultMode === REMOVED_MODE) {
		keys.defaultMode = REMOVED_MODE_FALLBACK;
		warn("defaultMode", REMOVED_MODE_MESSAGE);
	}
	const agentModes = keys.children?.agentModes;
	if (agentModes && typeof agentModes === "object" && !Array.isArray(agentModes)) {
		// Warned here, replaced by resolveChildMode when the entry decides a spawn's mode.
		for (const [agent, mode] of Object.entries(agentModes)) {
			if (mode === REMOVED_MODE) warn(`children.agentModes.${agent}`, REMOVED_MODE_MESSAGE);
		}
	}
	if (root.productionSupport !== undefined) {
		warn("productionSupport", `key ignored — ${REMOVED_MODE} mode was removed`);
	}
	return issues;
}

/** A project or local file can only make the user's mode stricter (D30): any other `defaultMode` is dropped with a warning. */
function dropLooserDefaultMode(root: Record<string, unknown>, parsed: ParsedScope, userMode: PermissionMode, file: string) {
	const written = root.defaultMode;
	if (written === undefined) return;
	const mode = parsed.keys?.defaultMode; // the removed mode is replaced here already
	const isKnown = isValidMode(mode);
	if (isKnown && strictestMode(mode, userMode) === mode) return;
	delete parsed.keys?.defaultMode;
	const shown = typeof written === "object" && written !== null ? "a list or object" : JSON.stringify(written);
	parsed.issues.push({
		spec: "defaultMode",
		action: "allow",
		file,
		message: `${shown} is ${isKnown ? "looser than your default mode" : "not a permission mode"} and is ignored. `
			+ `Your default mode is "${userMode}"; to change it, set defaultMode in the pi-user permissions.json (agent dir)`,
		warn: true,
	});
}

/** Later scopes (user → project → local) win per key. */
function mergeKeys(target: PiConfigKeys, incoming: PiConfigKeys) {
	if (incoming.defaultMode !== undefined) target.defaultMode = incoming.defaultMode;
	if (incoming.children !== undefined) target.children = incoming.children;
}

function emptyFloor(): Floor {
	return { protectedPaths: [], blockPatterns: [], criticalDeletePaths: [], dangerLabels: [] };
}

/**
 * Parse the floor keys of one root object (D15): `protectedPaths` and
 * `safety.{blockPatterns,criticalDeletePaths,dangerLabels}`. Strict (bundled
 * defaults) throws on the first problem and requires every one of the four
 * floor keys to be present and non-empty (after entry validation), so a
 * deleted or emptied key cannot load as a silently empty floor; non-strict
 * (pi files) records a RuleIssue per bad entry/key, skips it, continues, and
 * accepts absent keys. Holds no module-level
 * state: defaults.ts calls it while loader.ts is still mid-import (cycle).
 */
export function parseFloor(
	root: Record<string, unknown>,
	opts: { strict: boolean },
	file?: string,
): { floor: Floor; issues: RuleIssue[] } {
	const floor = emptyFloor();
	const issues: RuleIssue[] = [];
	const problem = (spec: string, message: string) => {
		if (opts.strict) throw new Error(`${spec}: ${message}`);
		issues.push({ spec, action: "allow", ...(file ? { file } : {}), message });
	};

	const readList = <T>(spec: string, value: unknown, accept: (entry: unknown) => T | undefined, out: T[]) => {
		if (value === undefined) return opts.strict ? problem(spec, "is missing") : undefined;
		if (!Array.isArray(value)) return problem(spec, "is not an array");
		for (const entry of value) {
			const accepted = accept(entry);
			if (accepted === undefined) problem(spec, `bad entry ${JSON.stringify(entry)}`);
			else out.push(accepted);
		}
		if (opts.strict && out.length === 0) problem(spec, "is empty");
	};
	const asString = (entry: unknown) => (typeof entry === "string" && entry.length > 0 ? entry : undefined);
	const asPattern = (entry: unknown): FloorPattern | undefined => {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
		const { pattern, description } = entry as Record<string, unknown>;
		return asString(pattern) !== undefined && asString(description) !== undefined
			? { pattern: pattern as string, description: description as string }
			: undefined;
	};

	readList("protectedPaths", root.protectedPaths, asString, floor.protectedPaths);

	const safety = root.safety;
	if (safety === undefined && !opts.strict) return { floor, issues };
	if (safety !== undefined && (typeof safety !== "object" || safety === null || Array.isArray(safety))) {
		problem("safety", "is not an object");
		return { floor, issues };
	}
	const block = (safety ?? {}) as Record<string, unknown>;
	for (const key of Object.keys(block)) {
		if (!["blockPatterns", "criticalDeletePaths", "dangerLabels"].includes(key)) problem(`safety.${key}`, "unknown key");
	}
	readList("safety.blockPatterns", block.blockPatterns, asPattern, floor.blockPatterns);
	readList("safety.criticalDeletePaths", block.criticalDeletePaths, asString, floor.criticalDeletePaths);
	readList("safety.dangerLabels", block.dangerLabels, asPattern, floor.dangerLabels);
	return { floor, issues };
}

/** Add-only merge (D15): strings dedupe by value, pattern objects by `pattern` (first wins). */
function mergeFloor(target: Floor, incoming: Floor) {
	target.protectedPaths = [...new Set([...target.protectedPaths, ...incoming.protectedPaths])];
	target.criticalDeletePaths = [...new Set([...target.criticalDeletePaths, ...incoming.criticalDeletePaths])];
	target.blockPatterns = unionPatterns(target.blockPatterns, incoming.blockPatterns);
	target.dangerLabels = unionPatterns(target.dangerLabels, incoming.dangerLabels);
}

function unionPatterns(existing: FloorPattern[], incoming: FloorPattern[]): FloorPattern[] {
	const seen = new Set(existing.map((entry) => entry.pattern));
	const added = incoming.filter((entry) => !seen.has(entry.pattern) && seen.add(entry.pattern));
	return [...existing, ...added];
}
