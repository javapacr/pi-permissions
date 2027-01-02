/**
 * Bash/PowerShell rule matching (FS1) — Claude semantics per the researcher
 * artifact (ccperms.md §3, "Bash" row):
 *
 * - `*` matches any text incl. spaces, at any position.
 * - Trailing ` *` or `:*` = word-boundary prefix: `Bash(npm run *)` matches
 *   `npm run build`, `npm run test -- --watch` AND bare `npm run`, but
 *   `Bash(ls *)` does NOT match `lsof`.
 * - `Bash(ls*)` (star glued to the word) matches `lsof` too — pure prefix.
 * - No `*` = exact full-string match.
 * - Allow rules match the full command text; wrapper stripping and piecewise
 *   compound approval for them are phase 2 (parking lot).
 */

import { commandName } from "../shell-words.ts";
import { withoutRtk, wordForms } from "./bash-words.ts";

/** Translate a Claude bash glob into an anchored RegExp. */
export function bashGlobToRegex(glob: string): RegExp {
	if (glob === "*") return /^.*$/;

	// Trailing ` *` or `:*`: word-boundary prefix. Mid-pattern stars stay greedy `.*`.
	// The boundary is a space or tab, never a line break: `\s` let `Bash(ls *)`
	// allow `ls\n<any command>` (#10). Deny/ask still see multi-line commands
	// through the normalised forms, where line breaks collapse to spaces.
	const boundaryMatch = glob.match(/^(.*)(?::\*| \*)$/s);
	if (boundaryMatch && boundaryMatch[1] !== undefined && glob.length > 2) {
		return new RegExp(`^${escapeGlob(boundaryMatch[1])}(?:[ \\t].*)?$`);
	}

	return new RegExp(`^${escapeGlob(glob)}$`);
}

/** Escape regex metacharacters except `*`, which becomes `.*` (any text incl. spaces). */
function escapeGlob(glob: string): string {
	return glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
}

function globRegex(glob: string, caseInsensitive: boolean): RegExp {
	const regex = bashGlobToRegex(glob);
	return caseInsensitive ? new RegExp(regex.source, "i") : regex;
}

const LINE_BREAK = /[\n\r\u2028\u2029]/;

/**
 * Matches what {@link globRegex} matches, without its backtracking: a regex with
 * several `.*` takes seconds on the many long forms of a wrapped command. `glob`
 * holds no line break; for a case-insensitive rule, `glob` and the text are
 * already {@link foldCase}d.
 */
function linearGlobMatcher(glob: string): (text: string) => boolean {
	const boundary = glob.length > 2 ? /^(.*)(?::\*| \*)$/.exec(glob)?.[1] : undefined;
	const globs = boundary === undefined ? [glob] : [boundary, `${boundary} *`, `${boundary}\t*`];
	const literals = globs.map((g) => g.split("*"));
	// Neither `.` nor the glob matches a line break, so the text must be one line.
	return (text) => !LINE_BREAK.test(text) && literals.some((parts) => matchesLiterals(parts, text));
}

/** True when `text` is `parts` in order with anything between them. */
function matchesLiterals(parts: string[], text: string): boolean {
	const first = parts[0]!;
	if (parts.length === 1) return text === first;
	const last = parts[parts.length - 1]!;
	const end = text.length - last.length;
	if (!text.startsWith(first) || !text.endsWith(last)) return false;
	let at = first.length;
	// The earliest place for each part leaves the most room for the next.
	for (const part of parts.slice(1, -1)) {
		const found = text.indexOf(part, at);
		if (found < 0) return false;
		at = found + part.length;
	}
	return at <= end;
}

/**
 * Matches one command whose words are already known, as one plain text: its
 * quotes may be gone, so a `|` or `$(` in it is text and must not be read as
 * shell again (#39). Blanks count as in {@link matchBashRule}.
 */
export function plainCommandMatcher(glob: string): (command: string) => boolean {
	const collapse = (text: string) => text.replace(/\s+/g, " ");
	const matches = linearGlobMatcher(collapse(glob));
	return (command) => matches(collapse(command).trim());
}

/** Case folding as the regex `i` flag does it: one UTF-16 unit at a time, never from non-ASCII to ASCII. */
function foldCase(text: string): string {
	return text.replace(/[a-z]+|[^\0-\x7f]/g, (part) => {
		const upper = part.toUpperCase();
		const isAscii = part.charCodeAt(0) < 128;
		return isAscii || (upper.length === 1 && upper.charCodeAt(0) >= 128) ? upper : part;
	});
}

/**
 * True when `command` matches the Claude bash glob `pattern`.
 *
 * `normalize` (deny/ask rules only — #10): also try every normalised form from
 * {@link bashMatchCandidates}, so a rule matches through newlines, whitespace
 * runs, a leading `sudo` and leading `VAR=val` assignments, then every form from
 * {@link wordForms}, so it matches inside chains and wrappers. It only ever adds
 * forms to the raw command, so it can make a rule match more, never less; allow
 * rules must NOT pass it (that would widen an allow — fail-open). A command too
 * convoluted to normalise within the bound matches (fail-closed).
 */
export function matchBashRule(
	pattern: string,
	command: string,
	opts?: { caseInsensitive?: boolean; normalize?: boolean },
): boolean {
	if (pattern === "*") return true;
	const caseInsensitive = opts?.caseInsensitive === true;
	const text = command.trim();
	if (!opts?.normalize) return globRegex(pattern, caseInsensitive).test(text);
	const matcher = (glob: string) => linearGlobMatcher(caseInsensitive ? foldCase(glob) : glob);
	const isRawMatch = LINE_BREAK.test(pattern)
		? globRegex(pattern, caseInsensitive).test(text)
		: matcher(pattern)(caseInsensitive ? foldedCommand(text) : text);
	if (isRawMatch) return true;
	const normalised = normaliseCached(command);
	if (normalised.overflow) return true;
	// Forms carry single spaces only, so the pattern's whitespace runs collapse too.
	const matches = matcher(pattern.replace(/\s+/g, " "));
	const anyMatches = (forms: string[]) => (caseInsensitive ? foldedOnce(forms) : forms).some(matches);
	if (anyMatches(normalised.forms)) return true;
	const words = wordFormsCached(command);
	return words === undefined || anyMatches(words);
}

/**
 * Most command-start positions one line may yield (its own start plus one per
 * peeled `sudo`/`VAR=val` prefix). Real commands need a handful; past this the
 * line is treated as matching every deny/ask rule rather than cut short.
 */
const MAX_STARTS_PER_LINE = 64;

/** sudo short options that take an argument (`-u root`, or attached: `-uroot`, `-u#0`, `-p:`). */
const SUDO_SHORT_WITH_ARG = new Set(["u", "g", "p", "C", "D", "r", "t", "T", "U", "R"]);
/** sudo short options that MAY take an argument (`-h` = help or `-h host`): try both. */
const SUDO_SHORT_MAYBE_ARG = new Set(["h"]);
/** sudo long options that take an argument when not written `--opt=value`. */
const SUDO_LONG_WITH_ARG = new Set([
	"user", "group", "prompt", "close-from", "chdir", "chroot", "role", "type",
	"command-timeout", "other-user", "host",
]);

/** A shell prefix assignment token: `NAME=…` or `NAME+=…` (value already tokenised). */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

type Normalised = { forms: string[]; overflow: boolean };

/** Single-entry memo: `evaluate` asks once per deny/ask rule for the same command. */
let memo: { command: string; result: Normalised } | undefined;

function normaliseCached(command: string): Normalised {
	if (memo?.command === command) return memo.result;
	const result = normalise(command);
	memo = { command, result };
	return result;
}

/** Folded copies of the memoised forms, so a long command is folded once rather than once per rule. */
const foldedForms = new WeakMap<string[], string[]>();

function foldedOnce(forms: string[]): string[] {
	let folded = foldedForms.get(forms);
	if (folded === undefined) foldedForms.set(forms, (folded = forms.map(foldCase)));
	return folded;
}

/** The same for the raw command. */
let foldMemo: { text: string; folded: string } | undefined;

function foldedCommand(text: string): string {
	if (foldMemo?.text !== text) foldMemo = { text, folded: foldCase(text) };
	return foldMemo.folded;
}

let wordMemo: { command: string; forms: string[] | undefined } | undefined;

function wordFormsCached(command: string): string[] | undefined {
	if (wordMemo?.command !== command) wordMemo = { command, forms: wordForms(command) };
	return wordMemo.forms;
}

/**
 * Normalised forms of `command` that deny/ask rules also match against (#10):
 *
 * 1. Backslash-newline continuations are joined both as bash does (removed)
 *    and with a space.
 * 2. Each line (split on CR/LF) is its own command, and so is the whole
 *    command; each has whitespace runs collapsed to one space and is trimmed.
 * 3. The same for the command without the `rtk ` words that RTK inserts.
 * 4. From each, leading `VAR=val` assignments and a leading `sudo` with its
 *    option flags are peeled repeatedly; every reachable command start is a
 *    form. An ambiguous sudo flag (`-h`) yields both readings.
 *
 * Chaining, wrappers, absolute paths and `rm` flag order are left to
 * {@link wordForms}.
 */
export function bashMatchCandidates(command: string): string[] {
	return normalise(command).forms;
}

function normalise(command: string): Normalised {
	const forms = new Set<string>();
	const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();
	const units = new Set<string>();
	for (const text of new Set([command, withoutRtk(command)])) {
		for (const joined of new Set([text.replace(/\\\r?\n/g, ""), text.replace(/\\\r?\n/g, " ")])) {
			units.add(collapse(joined));
			for (const line of joined.split(/\r\n|\r|\n/)) units.add(collapse(line));
		}
	}
	for (const unit of units) {
		if (unit === "") continue;
		// Fallback sub-units (see COMPLEX_WORD): at most MAX_STARTS_PER_LINE
		// word boundaries per unit, past which the unit overflows (fail-closed).
		const pending = [unit];
		const seen = new Set<string>();
		let budget = MAX_STARTS_PER_LINE;
		while (pending.length > 0) {
			const current = pending.pop()!;
			if (current === "" || seen.has(current)) continue;
			seen.add(current);
			const result = commandStarts(tokenize(current));
			if (result === undefined) return { forms: [...forms], overflow: true };
			for (const start of result.starts) forms.add(current.slice(start));
			if (result.fallbackFrom !== undefined) {
				// Every later word boundary may be where the command starts.
				for (let p = current.indexOf(" ", result.fallbackFrom); p >= 0; p = current.indexOf(" ", p + 1)) {
					if (--budget < 0) return { forms: [...forms], overflow: true };
					pending.push(current.slice(p + 1));
				}
			}
		}
	}
	return { forms: [...forms], overflow: false };
}

/**
 * Indices of the words that may start a command once `VAR=val` and `sudo …`
 * prefixes are peeled off `words`, which are already split and unquoted; `sudo`
 * also counts by path. `undefined` past {@link MAX_STARTS_PER_LINE}.
 */
export function peeledStarts(words: string[]): number[] | undefined {
	const tokens = words.map((word, start) => ({
		start,
		text: !ENV_ASSIGNMENT.test(word) && commandName(word) === "sudo" ? "sudo" : word,
	}));
	// `fallbackFrom` is for words whose bounds are unsure; these are exact.
	return commandStarts(tokens)?.starts;
}

type Token = { start: number; text: string };

/**
 * Split a collapsed line into shell words, keeping quoted strings, `\x`
 * escapes, backticks and `$(…)` inside one word. Linear; an unterminated
 * quote runs to the end of the line.
 */
function tokenize(s: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < s.length) {
		if (s[i] === " ") {
			i++;
			continue;
		}
		const start = i;
		while (i < s.length && s[i] !== " ") {
			const c = s[i];
			if (c === "\\") {
				i += 2;
			} else if (c === "'" || c === "`") {
				const end = s.indexOf(c, i + 1);
				i = end < 0 ? s.length : end + 1;
			} else if (c === '"') {
				i++;
				while (i < s.length && s[i] !== '"') i += s[i] === "\\" ? 2 : 1;
				i++;
			} else if (c === "$" && (s[i + 1] === "(" || s[i + 1] === "{")) {
				// `$(…)` / `${…}` by bracket depth only. Quotes nested inside are not
				// modelled; such words take the fail-closed path in commandStarts.
				const open = s[i + 1]!;
				const close = open === "(" ? ")" : "}";
				let depth = 1;
				i += 2;
				while (i < s.length && depth > 0) {
					if (s[i] === open) depth++;
					else if (s[i] === close) depth--;
					i++;
				}
			} else {
				i++;
			}
		}
		i = Math.min(i, s.length);
		tokens.push({ start, text: s.slice(start, i) });
	}
	return tokens;
}

/**
 * A prefix word (assignment value or sudo option argument) the tokenizer
 * cannot bound exactly: substitutions and expansions (whose nested quotes it
 * does not model), `$[…]`, process substitution, ANSI-C `$'…'` quoting, arrays
 * `=(…)`, or an unterminated quote. The real command may start at any later
 * word boundary of the raw line, so `normalise` re-reads the line from each
 * one (fail-closed, within the start budget).
 */
const COMPLEX_WORD = /\$[({'[]|`|=\(|[<>]\(/;

function complex(word: string | undefined): boolean {
	return word !== undefined && (COMPLEX_WORD.test(word) || unterminated(word));
}

function unterminated(word: string): boolean {
	let quote: string | undefined;
	for (let k = 0; k < word.length; k++) {
		const c = word[k];
		if (quote === undefined) {
			if (c === "\\") k++;
			else if (c === "'" || c === '"') quote = c;
		} else if (c === quote) {
			quote = undefined;
		} else if (quote === '"' && c === "\\") {
			k++;
		}
	}
	return quote !== undefined || word.endsWith("\\");
}

/**
 * Offsets of every command start reachable by peeling `VAR=val` and `sudo …`
 * prefixes, starting at token 0. Visits each token index at most once per
 * role, so it is linear in the token count; `undefined` past
 * {@link MAX_STARTS_PER_LINE} (the caller fails closed).
 */
function commandStarts(tokens: Token[]): { starts: number[]; fallbackFrom?: number } | undefined {
	const starts = new Set<number>();
	let fallbackFrom: number | undefined;
	const sudoWalked = new Set<number>();
	const queue = [0];
	const enqueue = (indices: Iterable<number>): void => {
		for (const index of indices) queue.push(index);
	};
	while (queue.length > 0) {
		const i = queue.pop()!;
		const token = tokens[i];
		if (token === undefined || starts.has(i)) continue;
		starts.add(i);
		if (starts.size > MAX_STARTS_PER_LINE) return undefined;
		if (ENV_ASSIGNMENT.test(token.text)) {
			if (complex(token.text)) fallbackFrom = Math.min(fallbackFrom ?? token.start, token.start);
			queue.push(i + 1);
		} else if (token.text.toLowerCase() === "sudo") {
			const walk = sudoCommandIndices(tokens, i + 1, sudoWalked);
			if (walk === undefined) return undefined;
			if (walk.fallbackFrom !== undefined) fallbackFrom = Math.min(fallbackFrom ?? walk.fallbackFrom, walk.fallbackFrom);
			enqueue(walk.found);
		}
	}
	return { starts: [...starts].map((i) => tokens[i]!.start), fallbackFrom };
}

/**
 * Token indices where the command after a `sudo` may begin, walking its
 * options from `from`. `walked` is shared across every sudo on the line, so a
 * token index is walked once in total. `fallbackFrom` is the earliest option that
 * is, or may take, a word the tokenizer cannot bound ({@link COMPLEX_WORD}).
 */
function sudoCommandIndices(
	tokens: Token[],
	from: number,
	walked: Set<number>,
): { found: number[]; fallbackFrom?: number } | undefined {
	const found: number[] = [];
	let fallbackFrom: number | undefined;
	const pending = [from];
	while (pending.length > 0) {
		if (found.length > MAX_STARTS_PER_LINE) return undefined;
		const i = pending.pop()!;
		const tok = tokens[i]?.text;
		if (tok === undefined || walked.has(i)) continue;
		walked.add(i);
		if (tok.startsWith("-") && (complex(tok) || complex(tokens[i + 1]?.text))) {
			// The walk is not in order, and words before the earliest one must not be missed.
			const { start } = tokens[i]!;
			fallbackFrom = Math.min(fallbackFrom ?? start, start);
		}
		if (tok === "--") {
			found.push(i + 1);
		} else if (tok.startsWith("--")) {
			// getopt_long accepts any unambiguous prefix (`--us root`), so a name
			// that abbreviates an argument-taking option is read both ways.
			const name = tok.slice(2);
			if (name.includes("=")) {
				pending.push(i + 1);
			} else if (SUDO_LONG_WITH_ARG.has(name)) {
				pending.push(i + 2);
			} else {
				pending.push(i + 1);
				if (name !== "" && [...SUDO_LONG_WITH_ARG].some((option) => option.startsWith(name))) pending.push(i + 2);
			}
		} else if (tok.length > 1 && tok.startsWith("-")) {
			// Short-option cluster: the first letter that takes an argument ends it;
			// with nothing after that letter in the token, the next token is the argument.
			let next = i + 1;
			for (let k = 1; k < tok.length; k++) {
				const last = k === tok.length - 1;
				if (SUDO_SHORT_WITH_ARG.has(tok[k]!)) {
					next = last ? i + 2 : i + 1;
					break;
				}
				if (SUDO_SHORT_MAYBE_ARG.has(tok[k]!) && last) {
					pending.push(i + 2);
					break;
				}
			}
			pending.push(next);
		} else {
			found.push(i);
			// sudo takes assignments and options in any order: `sudo A=1 -u root rm`.
			if (/^[^\\/=][^=]*=/.test(tok)) pending.push(i + 1);
		}
	}
	return { found, fallbackFrom };
}
