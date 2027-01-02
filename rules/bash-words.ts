/**
 * The word-level side of deny/ask bash matching: every command inside a chain
 * or a wrapper, as the shell would see its words. `rules/bash.ts` imports this
 * file and this file imports its `peeledStarts`; neither calls the other while
 * loading, so the cycle is harmless.
 */

import { homedir } from "node:os";
import { basename } from "node:path";
import { commandIndex, commandName, readShell, SHELLS, TooComplexError, unmask, type ShellWord } from "../shell-words.ts";
import { peeledStarts } from "./bash.ts";

/** Words after a wrapper (or `-exec`s of one find, or commands behind stacked `rtk` and `mise exec --`) that are each read as a command start. */
const MAX_LATER_WORDS = 64;

/** Total length of all forms built for one command line, before their blanks collapse; bounds the time and memory they take. */
const MAX_FORM_CHARS = 4_000_000;

/** Commands that run a command given in their arguments. `sudo` is `peeledStarts`' job. */
const WRAPPERS = new Set([
	...SHELLS,
	"env", "doas", "nice", "ionice", "nohup", "timeout", "gtimeout", "stdbuf", "setsid",
	"time", "command", "builtin", "exec", "xargs", "caffeinate", "flock", "chroot",
]);
/** The wrappers `commandIndex` skips as prefixes. */
const SKIPPED_WRAPPERS = new Set(["time", "command", "builtin"]);
/** `rtk` subcommands that run their arguments as a command. Every other one is named like the command it runs. */
const RTK_RUNNERS = new Set(["proxy", "bypass", "run", "err", "test", "summary"]);
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/**
 * Extra forms of `command` for deny/ask rules only: they may match more than
 * the command runs, which is wrong for an allow. `undefined` means the command
 * is too complex to read, so every rule must match it.
 */
export function wordForms(command: string): string[] | undefined {
	const forms: Forms = { texts: new Set(), chars: 0 };
	try {
		for (const text of new Set([command, withoutRtk(command)])) {
			forms.chars = 0;
			// "~" keeps `~` as a rule writes it; the real home matches absolute rules.
			for (const home of ["~", homedir()]) {
				for (const { words } of readShell(text, home, undefined)) {
					if (!addSimpleCommand(forms, words)) return undefined;
				}
			}
		}
	} catch (error) {
		if (error instanceof TooComplexError) return undefined;
		throw error;
	}
	return [...forms.texts];
}

/**
 * `command` without the `rtk ` that RTK's pi extension puts before the commands
 * in it, and without `rtk proxy `, so rules that spell more than one command or the words before `rtk`
 * still match: `curl * | sh` on `rtk curl x | sh`, `uv run pytest *` on `uv run
 * rtk pytest`. Only an extra form, as it also drops a plain argument `rtk`.
 */
export function withoutRtk(command: string): string {
	return command.replace(/(?<![\w./$=-])rtk[ \t]+(?:(?:proxy|bypass)[ \t]+)?/g, "");
}

/** The forms of one command line, and the length of all built for one text, repeats included. */
type Forms = { texts: Set<string>; chars: number };

/** False when the command is past a bound. */
function addSimpleCommand(forms: Forms, words: ShellWord[]): boolean {
	const at = commandIndex(words);
	if (at < 0) return true;
	if (isLookup(words.slice(0, at))) return true;
	const isWrapperSkipped = words.slice(0, at).some((w) => w.redirect === undefined && SKIPPED_WRAPPERS.has(w.text));
	const args = words.slice(at).filter((w) => w.redirect === undefined).map((w) => unmask(w.text));
	return addStarts(forms, args, isWrapperSkipped);
}

/**
 * True when the `prefix` that `commandIndex` skipped holds `command -v` or
 * `command -V`, which print what a name stands for and run nothing. Another
 * skipped wrapper before it may own the options (`A=1 time -o command -v rm`).
 */
function isLookup(prefix: ShellWord[]): boolean {
	const texts = prefix.filter((w) => w.redirect === undefined).map((w) => w.text);
	const at = texts.findIndex((text) => SKIPPED_WRAPPERS.has(text));
	if (texts[at] !== "command") return false;
	for (const text of texts.slice(at + 1)) {
		if (!/^-[pvV]+$/.test(text)) return false;
		if (/[vV]/.test(text)) return true;
	}
	return false;
}

/**
 * Add the forms of every command that `args` may start: past `sudo`/`VAR=`
 * prefixes, behind `rtk` and `mise exec --`, at `find`'s `-exec` words and at
 * every word after a wrapper, each of which may lead to more.
 */
function addStarts(forms: Forms, args: string[], isWrapperSkipped: boolean): boolean {
	if (isWrapperSkipped && args.length > MAX_LATER_WORDS) return false;
	const pending = isWrapperSkipped ? [...args.keys()] : [0];
	const seen = new Set<number>();
	// Peeling is transitive, so what one peel reached needs none of its own.
	const peeled = new Set<number>();
	let prefixed = 0;
	// The loop also visits what it appends to `pending`.
	for (const at of pending) {
		if (seen.has(at)) continue;
		seen.add(at);
		if (!addCommand(forms, args.slice(at), at > 0)) return false;
		if (!peeled.has(at)) {
			const starts = peeledStarts(args.slice(at));
			if (starts === undefined) return false;
			for (const start of starts) {
				peeled.add(at + start);
				pending.push(at + start);
			}
		}
		const name = commandName(args[at]!);
		if (name === "find") {
			let execs = 0;
			for (let i = at + 1; i < args.length - 1; i++) {
				if (!FIND_EXEC.has(args[i]!)) continue;
				if (++execs > MAX_LATER_WORDS) return false;
				pending.push(i + 1);
			}
		}
		for (const start of prefixedStarts(args, at)) {
			if (++prefixed > MAX_LATER_WORDS) return false;
			pending.push(start);
		}
		if (WRAPPERS.has(name)) {
			if (args.length - 1 - at > MAX_LATER_WORDS) return false;
			for (let i = at + 1; i < args.length; i++) pending.push(i);
		}
	}
	return true;
}

/**
 * Where the command behind `rtk` or `mise exec … --` at `args[at]` may start.
 * Not every later word, as after a {@link WRAPPERS} word: RTK's pi extension
 * puts `rtk` before ordinary commands, so `rtk grep curl src` must not match
 * `curl *`. `programIndex` is stricter, as the floor may not skip a word it is
 * unsure of; here a wrong start only adds a form.
 */
function prefixedStarts(args: string[], at: number): number[] {
	const name = commandName(args[at]!);
	const starts: number[] = [];
	if (name === "rtk") {
		const afterOptions = (from: number): number => {
			let i = from;
			while (args[i]?.startsWith("-")) i += args[i] === "--shell" ? 2 : 1;
			return i;
		};
		const first = afterOptions(at + 1);
		starts.push(first);
		if (RTK_RUNNERS.has(args[first] ?? "")) starts.push(afterOptions(first + 1));
	} else if (name === "mise") {
		const end = args.findIndex((arg, i) => i > at && /^(?:--|-c|--command)$/.test(arg));
		if (args.slice(at + 1, Math.max(end, 0)).some((arg) => arg === "exec" || arg === "x")) starts.push(end + 1);
	}
	return starts.filter((start) => start < args.length);
}

/**
 * The head as written, as its file name and as that in lowercase, each also
 * with `rm` flags merged. The last word after a wrapper may be a quoted script
 * (`bash -c 'cd ~/repos/curl && make'`), which is not a path, so it keeps only
 * its own text. False past {@link MAX_FORM_CHARS}.
 */
function addCommand(forms: Forms, [head, ...rest]: string[], isLater: boolean): boolean {
	const name = commandName(head!);
	const argLists = [rest];
	const merged = name === "rm" ? mergeRmFlags(rest) : undefined;
	if (merged !== undefined) argLists.push(merged);
	const isScript = isLater && rest.length === 0 && /^[^\s/]+\s[^]*\//.test(head!);
	for (const written of isScript ? [head!] : new Set([head!, basename(head!), name])) {
		for (const list of argLists) {
			// Rules do not match across line breaks, which a quoted word may hold.
			const form = [written, ...list].join(" ");
			forms.chars += form.length;
			if (forms.chars > MAX_FORM_CHARS) return false;
			forms.texts.add(form.replace(/\s+/g, " ").trim());
		}
	}
	return true;
}

/**
 * `rm`'s arguments with every recursive and force flag before `--` merged into
 * one `-rf`, `-r` or `-f` in front. `undefined` when there is none.
 */
function mergeRmFlags(args: string[]): string[] | undefined {
	let recursive = false;
	let force = false;
	const kept: string[] = [];
	const end = args.indexOf("--");
	for (const arg of end < 0 ? args : args.slice(0, end)) {
		// getopt_long takes any unambiguous prefix, such as `--rec`.
		if (arg.length > 2 && "--recursive".startsWith(arg)) recursive = true;
		else if (arg.length > 2 && "--force".startsWith(arg)) force = true;
		else if (/^-[^-]/.test(arg)) {
			recursive ||= /[rR]/.test(arg);
			force ||= arg.includes("f");
			const others = arg.slice(1).replace(/[rRf]/g, "");
			if (others !== "") kept.push(`-${others}`);
		} else kept.push(arg);
	}
	if (!recursive && !force) return undefined;
	const flag = `-${recursive ? "r" : ""}${force ? "f" : ""}`;
	return [flag, ...kept, ...(end < 0 ? [] : args.slice(end))];
}
