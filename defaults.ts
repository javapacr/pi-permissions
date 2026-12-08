/**
 * Bundled defaults (W2, D12): `defaults/permissions.json` shipped with the
 * package, validated strictly at import. A missing, unparsable or invalid
 * file throws, which fails extension load — there is deliberately no
 * hardcoded fallback. `/path` rules in it would anchor to the package dir,
 * so it uses only `~/` or absolute paths.
 */

import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import raw from "./defaults/permissions.json" with { type: "json" };
import type { Floor } from "./types.ts";
import { parseFloor } from "./loader.ts";
import { parseRuleSpec } from "./rules/parse.ts";

export const BUNDLED_DEFAULTS_FILE = fileURLToPath(new URL("./defaults/permissions.json", import.meta.url));

export type BundledDefaults = {
	permissions: { ask: string[] };
	protectedPaths: unknown;
	safety: unknown;
};

function fail(message: string): never {
	throw new Error(`pi-permissions: invalid bundled defaults ${BUNDLED_DEFAULTS_FILE}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validate(value: unknown): BundledDefaults {
	if (!isRecord(value)) return fail("root is not an object");
	for (const key of Object.keys(value)) {
		if (key !== "permissions" && key !== "protectedPaths" && key !== "safety") fail(`unknown key "${key}"`);
	}
	const permissions = value.permissions;
	if (!isRecord(permissions)) return fail(`"permissions" is not an object`);
	for (const key of Object.keys(permissions)) {
		if (key === "allow" || key === "deny") fail(`"${key}" list is not allowed in the bundled defaults`);
		if (key !== "ask") fail(`unknown permissions key "${key}"`);
	}
	const ask = permissions.ask;
	if (!Array.isArray(ask) || !ask.every((entry): entry is string => typeof entry === "string")) {
		return fail(`"permissions.ask" is not an array of strings`);
	}
	const packageDir = dirname(BUNDLED_DEFAULTS_FILE);
	for (const spec of ask) {
		const outcome = parseRuleSpec(spec, "ask", { home: homedir(), anchorDir: packageDir, cwd: packageDir });
		if (!outcome.ok) fail(`unparsable spec ${JSON.stringify(spec)}: ${outcome.issue.message}`);
	}
	return { permissions: { ask }, protectedPaths: value.protectedPaths, safety: value.safety };
}

function validateFloor(root: Record<string, unknown>): Floor {
	try {
		return parseFloor(root, { strict: true }).floor;
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err));
	}
}

export const BUNDLED_DEFAULTS: BundledDefaults = validate(raw);

/** The bundled floor lists (D15), validated strictly at import. */
// SAFETY: validate() returned a plain JSON object; parseFloor only reads its
// `protectedPaths` and `safety` keys, which it re-validates strictly.
export const BUNDLED_FLOOR: Floor = validateFloor(BUNDLED_DEFAULTS as unknown as Record<string, unknown>);
