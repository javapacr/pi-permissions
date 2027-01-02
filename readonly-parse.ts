/**
 * The strict parser of the read-only list (#39). It accepts only what bash
 * cannot turn into anything else: listed commands, plain or quoted words and
 * allowlisted flags, joined by `|`, `&&`, `||` or `;`. shell-words.ts reads
 * far more of the shell, and so may not decide what runs without a prompt.
 */

import type { CanonicalTarget } from "./types.ts";

export type Word = {
  /** The word with its quotes removed. */
  value: string;
  quoted: boolean;
  /** Starts with an unquoted `~`, which bash turns into the home folder. */
  tilde: boolean;
};

export type ReadOnlyPart = {
  name: string;
  /** The words after the command, or after the git subcommand. */
  args: Word[];
  /** The part as written. */
  text: string;
  /** The part as its unquoted words joined by single spaces. */
  joined: string;
  /** Reads below a folder. */
  isRecursive: boolean;
};

type Segment = { words: Word[]; text: string };

const OPERATORS = ["||", "&&", "|", ";"] as const;
const UNSUPPORTED_UNQUOTED = new Set(["$", "`", "\\", "<", ">", "(", ")", "{", "}", "#", "*", "?", "[", "]"]);
const UNSUPPORTED_DOUBLE_QUOTED = /[$`\\]/;
const PRINTABLE_ASCII = /^[\x21-\x7e]$/;
const CONTROL = /\p{Cc}/u;

const isBlank = (char: string | undefined): boolean => char === " " || char === "\t";

const endsWord = (next: string | undefined): boolean =>
  next === undefined || isBlank(next) || next === ";" || next === "|" || next === "&";

/** The parts of `command`, or undefined when it holds anything but words, quotes and the four operators. */
function splitCommand(command: string): Segment[] | undefined {
  const segments: Segment[] = [];
  let words: Word[] = [];
  let word: Word | undefined;
  let start = 0;
  const endWord = () => {
    if (word) words.push(word);
    word = undefined;
  };
  const endSegment = (end: number): boolean => {
    endWord();
    if (words.length === 0) return false;
    segments.push({ words, text: command.slice(start, end).trim() });
    words = [];
    return true;
  };

  for (let i = 0; i < command.length; ) {
    const char = command[i]!;
    const operator = OPERATORS.find((each) => command.startsWith(each, i));
    if (operator) {
      if (!endSegment(i)) return undefined;
      i += operator.length;
      start = i;
    } else if (isBlank(char)) {
      endWord();
      i++;
    } else if (char === "'" || char === '"') {
      const end = command.indexOf(char, i + 1);
      const inner = command.slice(i + 1, end);
      // A word is plain or quoted as a whole; pieces glued together are left to the prompt.
      if (word || !endsWord(command[end + 1])) return undefined;
      if (end < 0 || CONTROL.test(inner) || (char === '"' && UNSUPPORTED_DOUBLE_QUOTED.test(inner))) return undefined;
      word = { value: inner, quoted: true, tilde: false };
      i = end + 1;
    } else {
      // `&` is left here only when it is not `&&`.
      if (!PRINTABLE_ASCII.test(char) || char === "&" || UNSUPPORTED_UNQUOTED.has(char)) return undefined;
      if (char === "~") {
        const next = command[i + 1];
        if (word || !(next === "/" || endsWord(next))) return undefined;
        word = { value: "", quoted: false, tilde: true };
      }
      word ??= { value: "", quoted: false, tilde: false };
      word.value += char;
      i++;
    }
  }
  return endSegment(command.length) ? segments : undefined;
}

type FlagCheck = (flag: string) => boolean;

const anyFlag: FlagCheck = () => true;
const matching = (...patterns: RegExp[]): FlagCheck => (flag) => patterns.some((pattern) => pattern.test(flag));

const FIND_FLAGS = new Set(
  "-name -iname -path -ipath -regex -type -maxdepth -mindepth -size -mtime -mmin -newer -empty -prune -print -print0 -o -a -not".split(" "),
);

const COMMAND_FLAGS = new Map<string, FlagCheck>([
  ["cat", anyFlag],
  ["head", anyFlag],
  ["tail", anyFlag],
  ["stat", anyFlag],
  ["pwd", anyFlag],
  ["echo", anyFlag],
  ["which", anyFlag],
  ["ls", matching(/^-[A-KM-Za-z0-9@%,]+$/, /^--color(=.*)?$/)],
  ["wc", matching(/^-[lwcmL]+$/)],
  ["du", matching(/^-(?=.)[shackm]*(d\d*)?$/)],
  ["grep", matching(/^-(?=.)[rnilLcvwxEFPohHqsIe]*([ABCm]\d*)?$/, /^--(include|exclude|exclude-dir)=/, /^--color(=.*)?$/)],
  ["find", (flag) => FIND_FLAGS.has(flag)],
]);

/**
 * No clusters, and `=value` only where the option takes one. Nothing here may
 * print file content: a protected file in the history cannot always be
 * recognised. git diff and git show are left out for the same reason.
 */
const LOG_FLAGS = matching(
  /^-(w|n\d*|\d+)$/,
  /^--(numstat|shortstat|name-only|name-status|oneline|graph|all|abbrev-commit|reverse|follow|first-parent|no-merges|merges|no-color)$/,
  /^--(stat|decorate|max-count|since|until|author|grep|format|pretty)(=.*)?$/s,
);

const GIT_FLAGS = new Map<string, FlagCheck>([
  ["status", matching(/^-(?=.)[sb]*(u(no|all|normal)?)?$/, /^--(short|branch)$/, /^--(porcelain|untracked-files)(=.*)?$/)],
  ["log", LOG_FLAGS],
  ["rev-parse", matching(/^--(show-toplevel|git-dir)$/, /^--(short|abbrev-ref)(=.*)?$/)],
  ["ls-files", matching(/^-[mosc]$/, /^--(modified|others|cached|stage|exclude-standard)$/)],
]);

/** A placeholder of a git format that starts a program: `%G…` runs gpg, `%(describe)` another git. */
export const PROGRAM_FORMAT = /%[-+ ]?(G|\(describe)/;

function isRecursive(name: string, flags: string[]): boolean {
  if (name === "find" || name === "du") return true;
  if (name === "ls") return flags.some((flag) => !flag.startsWith("--") && flag.includes("R"));
  return name === "grep" && flags.some((flag) => !flag.startsWith("--") && flag.includes("r"));
}

function readOnlyPart({ words, text }: Segment): ReadOnlyPart | undefined {
  const [command, second] = words;
  if (!command || command.quoted || command.tilde) return undefined;
  const isGit = command.value === "git";
  if (isGit && (!second || second.quoted)) return undefined;
  const subcommand = isGit ? second!.value : undefined;
  const allows = subcommand === undefined ? COMMAND_FLAGS.get(command.value) : GIT_FLAGS.get(subcommand);
  if (!allows) return undefined;
  const args = words.slice(isGit ? 2 : 1);
  // Also after `--`: an option that takes a value may have taken the `--`.
  const flags = args.map((word) => word.value).filter((value) => value.startsWith("-") && value !== "--");
  if (!flags.every(allows)) return undefined;
  if (isGit && args.some((word) => PROGRAM_FORMAT.test(word.value))) return undefined;
  return {
    name: command.value,
    args,
    text,
    joined: words.map((word) => word.value).join(" "),
    isRecursive: isRecursive(command.value, flags),
  };
}

/** The parts of a command made of listed commands with allowed flags only; otherwise undefined. */
export function parseReadOnly(command: string): ReadOnlyPart[] | undefined {
  const parts = splitCommand(command)?.map(readOnlyPart);
  return parts?.every((part) => part !== undefined) ? parts : undefined;
}

const SANDBOX_ORIGINAL_COMMAND: symbol = Symbol.for("pi-claude-sandbox.original-command");

/**
 * bash keeps other white space, such as U+00A0, as part of a word; canonicalize
 * trims it off. Not a regex: one for the end is quadratic in a long blank run.
 */
function trimAsBash(command: string): string {
  let start = 0;
  let end = command.length;
  while (" \t\n".includes(command[start] ?? "x")) start++;
  while (end > start && " \t\n".includes(command[end - 1]!)) end--;
  return command.slice(start, end);
}

/**
 * The parts of a `bash` tool call that reads only, judged on the command as the
 * shell gets it. Another input key, such as a `cwd`, would change where it runs.
 */
export function readOnlyCallParts(
  toolName: string,
  input: Record<string, unknown>,
  target: CanonicalTarget,
): ReadOnlyPart[] | undefined {
  if (toolName !== "bash" || Object.keys(input).some((key) => key !== "command" && key !== "timeout")) return undefined;
  const stamped = (input as Record<string | symbol, unknown>)[SANDBOX_ORIGINAL_COMMAND];
  const raw = typeof stamped === "string" && stamped.trim() !== "" ? stamped : input.command;
  if (typeof raw !== "string" || trimAsBash(raw) !== target.command) return undefined;
  return parseReadOnly(target.command);
}
