/**
 * Faithful port of pi's tool path normalization (issue #6: the safety floor
 * must check the same file pi actually reads or writes).
 *
 * Mirrors `@earendil-works/pi-coding-agent` 0.87.1, `dist/utils/paths.js`:
 * `normalizeWindowsShellPath`, `normalizePath`, `resolvePath`. Pi's tools call
 * these through `dist/core/tools/path-utils.js` `resolveToCwd(filePath, cwd)`
 * = `resolvePath(filePath, cwd, { normalizeUnicodeSpaces: true,
 * stripAtPrefix: true })`. Options are fixed to that set here with an
 * injected home dir. Pi does NOT trim, so neither do we. Newer pi versions
 * resolve differently and look up other spellings: see `piToolPathCandidates`.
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
	return expandPiPath(normalized, home);
}

/** The part of `normalizePath` every pi version shares: Windows shell paths, `~`, `file://`. */
function expandPiPath(input: string, home: string): string {
	const normalized = process.platform === "win32" ? normalizeWindowsShellPath(input) : input;
	if (normalized === "~") return home;
	if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
		return join(home, normalized.slice(2));
	}
	if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
	return normalized;
}

/** Pi `resolvePath(input, cwd, opts)` as used by its tools. */
export function resolvePiToolPath(input: string, cwd: string, home: string): string {
	return resolveIn(cwd, normalizePiPath(input, home));
}

function resolveIn(cwd: string, p: string): string {
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/**
 * Every absolute path a pi path tool may open for `input` (#18), the
 * `resolvePiToolPath` one first, deduplicated. Pi opens the first that exists;
 * the safety floor checks them all, so it depends neither on that probe nor on
 * the pi version. Two lookups are mirrored from `dist/core/tools/path-utils.js`:
 *
 * - pi 1.7.0 `resolveReadPathAsync`: `@` stripped and Unicode spaces made plain,
 *   then the macOS variants of the resolved path.
 * - pi 1.12.0 `readCandidates`: the path as written, its macOS variants, then
 *   the same with Unicode spaces made plain; only the given spelling is varied.
 *
 * `lookup: false` is for `write`, which creates the path it is given: no
 * variants, only each version's own resolution.
 */
export function piToolPathCandidates(input: string, cwd: string, home: string, lookup: boolean): string[] {
	const resolved = resolvePiToolPath(input, cwd, home);
	const candidates = new Set(lookup ? macOsVariants(resolved) : [resolved]);
	for (const spelling of lookup ? spellings(input) : [input]) {
		try {
			candidates.add(resolveIn(cwd, expandPiPath(spelling, home)));
		} catch {
			// A malformed `file://` spelling: pi throws on it too, so it opens nothing.
		}
	}
	// Past PATH_MAX nothing can be opened; dropping those bounds the floor's work on agent-supplied input.
	return [...candidates].filter((p) => p === resolved || p.length <= 4096);
}

/** Pi 1.12.0 `spellings`: a file URL varies its decoded path, anything else itself. */
function spellings(input: string): string[] {
	return input.startsWith("file://") ? [input, ...urlForms(input)] : forms(input);
}

/** Pi 1.12.0 `urlForms`: the forms of a file URL's decoded names, written back percent-encoded. */
function urlForms(href: string): string[] {
	let url: URL;
	let names: string[][];
	try {
		url = new URL(href);
		names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
	} catch {
		return [];
	}
	return names[0]!.map((_, form) => {
		const varied = new URL(url);
		varied.pathname = names.map((name) => encodeURIComponent(name[form]!).replace(/%3A/gi, ":")).join("/");
		return varied.href;
	});
}

/** Pi 1.12.0 `forms`. */
function forms(p: string): string[] {
	return [...macOsVariants(p), ...macOsVariants(p.replace(UNICODE_SPACES, " "))];
}

/** Pi 1.12.0 `variants`, the same set 1.7.0 tries: U+202F before AM/PM, NFD, curly apostrophe, NFD + curly. */
function macOsVariants(p: string): string[] {
	const decomposed = p.normalize("NFD");
	return [
		p,
		p.replace(/ (AM|PM)\./gi, "\u202F$1."),
		decomposed,
		p.replace(/'/g, "\u2019"),
		decomposed.replace(/'/g, "\u2019"),
	];
}
