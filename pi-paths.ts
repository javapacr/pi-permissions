/**
 * Faithful port of pi's tool path normalization (issue #6: the safety floor
 * must check the same file pi actually reads or writes).
 *
 * Mirrors `@earendil-works/pi-coding-agent` 0.87.1, `dist/utils/paths.js`:
 * `normalizeWindowsShellPath`, `normalizePath`, `resolvePath`. Pi's tools call
 * these through `dist/core/tools/path-utils.js` `resolveToCwd(filePath, cwd)`
 * = `resolvePath(filePath, cwd, { normalizeUnicodeSpaces: true,
 * stripAtPrefix: true })`. Options are fixed to that set here with an
 * injected home dir. Pi does NOT trim, so neither do we.
 */

import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Convert Git Bash, MSYS, Cygwin, and WSL drive paths to native Windows form. */
function normalizeWindowsShellPath(filePath: string): string {
	if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
	const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) return filePath;
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1]!.toUpperCase()}:\\${suffix ?? ""}`;
}

/** Pi `normalizePath` with `{ normalizeUnicodeSpaces, stripAtPrefix, expandTilde, homeDir: home }`. */
export function normalizePiPath(input: string, home: string): string {
	let normalized = input.replace(UNICODE_SPACES, " ");
	if (normalized.startsWith("@")) normalized = normalized.slice(1);
	if (process.platform === "win32") normalized = normalizeWindowsShellPath(normalized);

	if (normalized === "~") return home;
	if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
		return join(home, normalized.slice(2));
	}
	if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
	return normalized;
}

/** Pi `resolvePath(input, cwd, opts)` as used by its tools. */
export function resolvePiToolPath(input: string, cwd: string, home: string): string {
	const normalized = normalizePiPath(input, home);
	return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}
