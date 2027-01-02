/**
 * The word-level side of deny/ask bash matching: every command inside a chain
 * or a wrapper, as the shell would see its words. `rules/bash.ts` imports this
 * file and this file imports its `normalise`; neither calls the other while
 * loading, so the cycle is harmless.
 */

import { homedir } from "node:os";
import { commandIndex, commandName, readShell, SHELLS, TooComplexError, unmask, type ShellWord } from "../shell-words.ts";
import { normalise } from "./bash.ts";

/** Words after a wrapper (or `-exec`s of one find) that are each read as a command start. */
const MAX_LATER_WORDS = 64;

/** Commands that run a command given in their arguments. `sudo` is `normalise`'s job. */
const WRAPPERS = new Set([
	...SHELLS,
	"env", "doas", "nice", "ionice", "nohup", "timeout", "gtimeout", "stdbuf", "setsid",
	"time", "command", "builtin", "exec", "xargs", "caffeinate", "flock", "chroot",
]);
/** The wrappers `commandIndex` skips as prefixes. */
const SKIPPED_WRAPPERS = new Set(["time", "command", "builtin"]);
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/**
 * Extra forms of `command` for deny/ask rules only: they may match more than
 * the command runs, which is wrong for an allow. `undefined` means the command
 * is too complex to read, so every rule must match it.
 */
export function wordForms(command: string): string[] | undefined {
	const forms = new Set<string>();
	try {
		// "~" keeps `~` as a rule writes it; the real home matches absolute rules.
		for (const home of ["~", homedir()]) {
			for (const { words } of readShell(command, home, undefined)) {
				if (!addSimpleCommand(forms, words)) return undefined;
			}
		}
	} catch (error) {
		if (error instanceof TooComplexError) return undefined;
		throw error;
	}
	return [...forms];
}

/** False when the command is past a bound. */
function addSimpleCommand(forms: Set<string>, words: ShellWord[]): boolean {
	const at = commandIndex(words);
	if (at < 0) return true;
	const isWrapperSkipped = words.slice(0, at).some((w) => w.redirect === undefined && SKIPPED_WRAPPERS.has(w.text));
	const args = words.slice(at).filter((w) => w.redirect === undefined).map((w) => unmask(w.text));
	if (!addStarts(forms, args, isWrapperSkipped)) return false;
	// One line, so that only `sudo`/`VAR=` peeling yields other forms: a line of a
	// quoted argument is not a command position.
	const joined = args.join(" ").replace(/\s+/g, " ").trim();
	const peeled = normalise(joined);
	if (peeled.overflow) return false;
	// `joined` itself was read above, with its quoted words still whole.
	return peeled.forms.every((form) => form === joined || addStarts(forms, form.split(" "), false));
}

/** Add the forms of every command that `args` may start. */
function addStarts(forms: Set<string>, args: string[], isWrapperSkipped: boolean): boolean {
	const starts = new Set([0]);
	if (commandName(args[0]!) === "find") {
		for (let i = 1; i < args.length - 1; i++) {
			if (FIND_EXEC.has(args[i]!)) starts.add(i + 1);
		}
		if (starts.size > MAX_LATER_WORDS + 1) return false;
	}
	const wrapperAt = isWrapperSkipped ? -1 : [...starts].find((i) => WRAPPERS.has(commandName(args[i]!)));
	if (wrapperAt !== undefined) {
		if (args.length - 1 - wrapperAt > MAX_LATER_WORDS) return false;
		for (let i = wrapperAt + 1; i < args.length; i++) starts.add(i);
	}
	for (const start of starts) addCommand(forms, args.slice(start));
	return true;
}

/** The head as written and as a lowercased basename, each also with `rm` flags merged. */
function addCommand(forms: Set<string>, [head, ...rest]: string[]): void {
	const name = commandName(head!);
	const argLists = [rest];
	const merged = name === "rm" ? mergeRmFlags(rest) : undefined;
	if (merged !== undefined) argLists.push(merged);
	for (const written of new Set([head!, name])) {
		// Rules do not match across line breaks, which a quoted word may hold.
		for (const list of argLists) forms.add([written, ...list].join(" ").replace(/\s+/g, " ").trim());
	}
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
