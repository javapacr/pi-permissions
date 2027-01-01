/**
 * Bounded shell reader for the bash side of the safety floor (#18). It splits
 * a command into simple commands and removes quoting the way bash does, so the
 * floor compares the words the shell would see instead of their spelling.
 *
 * It evaluates nothing: any expansion other than $HOME, $USER and $PWD becomes
 * {@link DYNAMIC}. Input that nests or brace-expands past the bounds throws
 * {@link TooComplexError}, and the floor blocks it.
 */

import { basename, isAbsolute, resolve } from "node:path";

/** Stands for text only the shell can know (`$X`, `$(…)`). */
export const DYNAMIC = "\uFDDF";

export class TooComplexError extends Error {}

export type ShellWord = {
  /** Quotes removed, `~` and braces expanded; quoted special characters are
   * masked (see {@link unmask}) so they are not read as globs. */
  text: string;
  /** The redirect operator this word is the target of. */
  redirect?: "<" | ">" | "<<<";
};

export type SimpleCommand = {
  words: ShellWord[];
  /** Working directory after preceding `cd`s, masked like a word, and a glob if
   * a `cd` target was one; undefined when unknown. */
  cwd: string | undefined;
};

const MAX_DEPTH = 32;
/** Distinct heredoc delimiters that may be missing (each costs a full scan). */
const MAX_OPEN_HEREDOCS = 32;
const PATH_MAX = 4096;
/** File names are at most 255 bytes. */
const MAX_GLOB_SEGMENT = 256;
/** Reader steps allowed per input character. One pass needs at most one; nested
 * shell code and unterminated quotes are read again. */
const STEPS_PER_CHAR = 16;
/** Characters one command may produce by brace expansion. */
const MAX_BRACE_CHARS = 1 << 18;

/** Commands whose arguments are themselves shell code. */
const SHELLS = new Set(["sh", "ash", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "su", "trap", "watch"]);
/** Words that may precede the command word of a simple command. */
/** Words that open and close a compound command, in command position. */
const OPENERS = new Set(["{", "if", "while", "until", "for", "select", "case"]);
const CLOSERS = new Set(["}", "fi", "done", "esac"]);
const COMMAND_PREFIXES = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "time", "command", "builtin"]);

/** Characters that are special only when unquoted. Masked as Unicode
 * noncharacters, which no real text or file name holds. */
const SPECIAL = "~*?[]{},";
const MASK_BASE = 0xfdd0;

export const mask = (s: string): string =>
  s.replace(/[~*?[\]{},]/g, (c) => String.fromCharCode(MASK_BASE + SPECIAL.indexOf(c)));

export const unmask = (s: string): string => s.replace(/[\uFDD0-\uFDD7]/g, (c) => SPECIAL[c.charCodeAt(0) - MASK_BASE]!);

export const commandName = (word: string): string => basename(unmask(word)).toLowerCase();

/** Index of the command word: past redirects, assignments, words such as `then`
 * and `function NAME`. -1 when there is none. */
export function commandIndex(words: ShellWord[]): number {
  let optionsOf = false; // after `time`, `command` or `builtin`
  for (let i = 0; i < words.length; i++) {
    const { text, redirect } = words[i]!;
    if (redirect !== undefined || (optionsOf && text.startsWith("-"))) continue;
    optionsOf = /^(?:time|command|builtin)$/.test(text);
    if (text === "function") i++;
    else if (!COMMAND_PREFIXES.has(text) && !/^[A-Za-z_]\w*\+?=/.test(text)) return i;
  }
  return -1;
}

/** How many compound commands `words` opens, less those it closes. */
function compoundDepth(words: ShellWord[]): number {
  let depth = 0;
  for (const { text } of words) {
    if (OPENERS.has(text)) depth++;
    else if (CLOSERS.has(text)) depth--;
    if (!COMMAND_PREFIXES.has(text)) break;
  }
  return words[0]?.text === "case" && words.at(-1)!.text === "esac" ? depth - 1 : depth;
}

/** Every simple command in `command`, including those in substitutions,
 * subshells, `bash -c`/`eval` strings and heredocs fed to a shell. */
export function readShell(command: string, home: string, cwd: string | undefined): SimpleCommand[] {
  const out: SimpleCommand[] = [];
  new Reader(command, home, out, { braceChars: MAX_BRACE_CHARS, steps: 10_000 + STEPS_PER_CHAR * command.length }, 0).list(
    undefined,
    cwd === undefined ? undefined : mask(cwd),
    false,
  );
  return out;
}

/** What is left of the work one command may cost, shared by nested readers. */
type Budget = { braceChars: number; steps: number };

type Heredoc = { delimiter: string; quoted: boolean; stripTabs: boolean };

class Reader {
  private i = 0;
  private word = "";
  /** A word is open, even if empty (`''`). */
  private open = false;
  /** An unterminated `"` was found: later ones are dropped, not read as quotes. */
  private ignoreDoubleQuotes = false;
  /** The same for an unterminated `${`. */
  private ignoreParameters = false;
  /** Heredocs opened on the current line, and whether a shell runs on it. */
  private pending: Heredoc[] = [];
  private lineHasShell = false;
  /** Directories left by `pushd`. */
  private readonly dirs: (string | undefined)[] = [];
  /** Heredoc delimiters already found to have no closing line. */
  private readonly unclosed = new Set<string>();
  private readonly s: string;
  private readonly home: string;
  private readonly out: SimpleCommand[];
  private readonly budget: Budget;
  private depth: number;

  constructor(s: string, home: string, out: SimpleCommand[], budget: Budget, depth: number) {
    this.s = s;
    this.home = home;
    this.out = out;
    this.budget = budget;
    this.depth = depth;
    if (depth > MAX_DEPTH) throw new TooComplexError();
  }

  /** Read commands up to an unquoted `close` or the end of the text. A `cd`
   * inside affects only this list, as in a subshell; the directory it ends in
   * is returned for `eval`, which runs in the current shell. */
  list(close: ")" | undefined, startCwd: string | undefined, arithmetic: boolean): string | undefined {
    if (++this.depth > MAX_DEPTH) throw new TooComplexError();
    const saved = { word: this.word, open: this.open };
    this.word = "";
    this.open = false;
    let cwd = startCwd;
    let words: ShellWord[] = [];
    let redirect: ShellWord["redirect"];
    let heredoc: { stripTabs: boolean; from: number } | undefined;
    // Where the last command started, if it was a `cd`.
    let beforeCd: { cwd: string | undefined } | undefined;
    // The open `cd x || y` commands: where `x` leads, and where `y` starts.
    const ors: { cwd: string | undefined; start: string | undefined; compounds: number; ran: boolean }[] = [];
    let compounds = 0;
    let piped = false;
    let openCases = 0;
    const s = this.s;

    const endWord = (): void => {
      if (!this.open) return;
      if (heredoc !== undefined) {
        const quoted = /['"\\]/.test(s.slice(heredoc.from, this.i));
        this.pending.push({ delimiter: unmask(this.word), quoted, stripTabs: heredoc.stripTabs });
      } else {
        for (const text of this.expandBraces(this.word)) words.push({ text: this.expandTilde(text, cwd), redirect });
      }
      this.word = "";
      this.open = false;
      redirect = undefined;
      heredoc = undefined;
    };
    const endCommand = (): void => {
      endWord();
      if (words.length > 0) {
        this.out.push({ words, cwd });
        const first = words[commandIndex(words)]?.text;
        beforeCd = undefined;
        if (first === "cd" || first === "pushd" || first === "popd") {
          beforeCd = { cwd };
          if (!piped) cwd = this.cwdAfter(words, cwd); // `x | cd y` runs in a subshell
        } else {
          cwd = this.nestedShell(words, cwd);
        }
        for (const or of ors) or.ran = true;
        compounds += compoundDepth(words);
        if (first === "case" && words.at(-1)!.text !== "esac") openCases++;
        else if (first === "esac" && openCases > 0) openCases--;
      }
      words = [];
      redirect = undefined;
      heredoc = undefined;
    };

    // The `y` of `cd x || y` ends at a separator outside its own compounds. The
    // shell is then where `x` leads or, when `y` changed folder, maybe there.
    const endOr = (): void => {
      for (let or = ors.at(-1); or?.ran && compounds <= or.compounds; or = ors.at(-1)) {
        ors.pop();
        if (cwd !== or.start) this.nested(s.slice(this.i), cwd, close);
        cwd = or.cwd;
      }
    };

    while (this.i < s.length) {
      this.step();
      const c = s[this.i]!;
      const next = s[this.i + 1];
      if (c === close) {
        endCommand();
        this.i++;
        if (openCases === 0) break; // else it ends a `case` pattern
      } else if (c === " " || c === "\t" || c === "\r") {
        endWord();
        this.i++;
      } else if (c === "\n") {
        endCommand();
        this.i++;
        beforeCd = undefined;
        piped = false;
        const docs = this.pending;
        const isCode = this.lineHasShell;
        this.pending = [];
        this.lineHasShell = false;
        for (const doc of docs) this.heredocBody(doc, isCode, cwd);
        endOr();
      } else if (c === "&" && next === ">") {
        endWord();
        this.i++;
      } else if (c === ";" || c === "|" || c === "&" || c === ")") {
        endCommand();
        const double = next === c;
        this.i += double ? 2 : 1;
        if (beforeCd && c === "|" && double) {
          // y runs where the failed `cd` left it.
          ors.push({ cwd, start: beforeCd.cwd, compounds, ran: false });
          cwd = beforeCd.cwd;
        } else if (beforeCd && (c === "|" || c === "&") && !double) {
          cwd = beforeCd.cwd; // a `cd` in a pipeline or background job
        } else if (c !== "|") {
          endOr();
        }
        beforeCd = undefined;
        piped = c === "|" && !double;
      } else if (c === "(") {
        endCommand();
        this.i++;
        this.list(")", cwd, arithmetic);
        for (const or of ors) or.ran = true;
      } else if ((c === "<" || c === ">") && next === "(") {
        this.i += 2;
        this.list(")", cwd, false);
        this.append(DYNAMIC);
      } else if (c === "<" || c === ">") {
        // A bare number glued to the operator is a file descriptor.
        if (/^\d+$/.test(this.word)) {
          this.word = "";
          this.open = false;
        }
        endWord();
        const op = /^(?:<<<|<<-|<<|<&|<>|<|>>|>\||>&|>)/.exec(s.slice(this.i, this.i + 3))![0];
        this.i += op.length;
        redirect = op === "<<<" ? op : c;
        if ((op === "<<" || op === "<<-") && !arithmetic) {
          while (s[this.i] === " " || s[this.i] === "\t") this.i++;
          heredoc = { stripTabs: op === "<<-", from: this.i };
        }
      } else if (c === "#" && !this.open) {
        const end = s.indexOf("\n", this.i);
        this.i = end < 0 ? s.length : end;
      } else {
        this.wordPart(cwd);
      }
    }
    endCommand();
    this.word = saved.word;
    this.open = saved.open;
    this.depth--;
    return cwd;
  }

  private step(): void {
    if (--this.budget.steps < 0) throw new TooComplexError();
  }

  private append(text: string): void {
    this.word += text;
    this.open = true;
  }

  /** One unquoted character, escape, quoted string or expansion. */
  private wordPart(cwd: string | undefined): void {
    const s = this.s;
    const c = s[this.i]!;
    if (c === "\\") {
      const next = s[this.i + 1];
      this.i += 2;
      if (next !== undefined && next !== "\n") this.append(mask(next));
    } else if (c === "'") {
      const end = s.indexOf("'", this.i + 1);
      // Unterminated: drop the quote and keep reading, so later lines are still checked.
      if (end >= 0) this.append(mask(s.slice(this.i + 1, end)));
      this.i = end < 0 ? this.i + 1 : end + 1;
    } else if (c === '"') {
      const start = ++this.i;
      if (this.ignoreDoubleQuotes) return;
      const before = this.word;
      this.append("");
      if (!this.quotedUntil('"', cwd)) {
        this.ignoreDoubleQuotes = true;
        this.word = before;
        this.i = start;
      }
    } else if (c === "$") {
      this.dollar(false, cwd);
    } else if (c === "`") {
      this.backtick(false, cwd);
    } else {
      this.i++;
      this.append(c);
    }
  }

  /** Double-quoted text up to `close`; false when the text ends first. */
  private quotedUntil(close: '"' | "}" | undefined, cwd: string | undefined, singleQuotes = false): boolean {
    const s = this.s;
    while (this.i < s.length) {
      this.step();
      const c = s[this.i]!;
      if (c === close) {
        this.i++;
        return true;
      }
      if (c === "\\") {
        const next = s[this.i + 1];
        this.i += 2;
        if (next === "\n" || next === undefined) continue;
        this.append((/[$`"\\]/.test(next) ? "" : "\\") + mask(next));
      } else if (c === "$") {
        this.dollar(!singleQuotes, cwd);
      } else if (c === "`") {
        this.backtick(!singleQuotes, cwd);
      } else if (close === "}" && (c === '"' || (c === "'" && singleQuotes))) {
        this.wordPart(cwd);
      } else {
        this.i++;
        this.append(mask(c));
      }
    }
    return close === undefined;
  }

  private dollar(quoted: boolean, cwd: string | undefined): void {
    const s = this.s;
    const next = s[this.i + 1];
    if (next === "(") {
      this.i += 2;
      this.list(")", cwd, s[this.i] === "(");
      this.append(DYNAMIC);
    } else if (next === "{" && this.ignoreParameters) {
      this.i += 2;
      this.append(DYNAMIC);
    } else if (next === "{") {
      if (++this.depth > MAX_DEPTH) throw new TooComplexError();
      // `${HOME}`, `${HOME:-x}`, `${HOME:?}` and `${HOME%/}` are all $HOME.
      const known = /^\{(HOME|USER|PWD)(?=\}|:?[-=?]|%%?\/\})/.exec(s.slice(this.i + 1, this.i + 10));
      this.i += 2 + (known?.[1]!.length ?? 0);
      // Inside double quotes, bash still honours single quotes in a pattern (`${v#'"'}`).
      const pattern = /^\{!?(?:\w+|[@*#?$!-])(?:\[[^\]]*\])?[#%/^,]/.test(s.slice(this.i - 1 - (known?.[1]!.length ?? 0), this.i + 256));
      const before = this.word;
      const start = this.i;
      // Read for the commands nested in it. Unterminated: keep reading after it.
      if (!this.quotedUntil("}", cwd, !quoted || pattern)) {
        this.ignoreParameters = true;
        this.i = start;
      }
      this.word = before;
      this.append(known ? this.variable(known[1]!, cwd) : DYNAMIC);
      this.depth--;
    } else if (next === "'" && !quoted) {
      this.i += 2;
      this.ansiC();
    } else if (next === '"' && !quoted) {
      this.i++;
    } else {
      const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(s.slice(this.i + 1, this.i + 65))?.[0];
      this.i += 1 + (name?.length ?? 0);
      this.append(name === undefined ? "$" : this.variable(name, cwd));
    }
  }

  private variable(name: string, cwd: string | undefined): string {
    if (name === "HOME") return mask(this.home);
    if (name === "USER") return mask(basename(this.home));
    if (name === "PWD" && cwd !== undefined) return cwd;
    return DYNAMIC;
  }

  /** `$'…'`: decode the escapes that can spell a path. */
  private ansiC(): void {
    const s = this.s;
    let text = "";
    while (this.i < s.length && s[this.i] !== "'") {
      if (s[this.i] !== "\\") {
        text += s[this.i++];
        continue;
      }
      const escape = /^\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/.exec(s.slice(this.i, this.i + 10));
      if (escape) {
        const hex = escape[1] ?? escape[2] ?? escape[3];
        const code = hex !== undefined ? parseInt(hex, 16) : parseInt(escape[4]!, 8) & 0xff;
        text += code <= 0x10ffff ? String.fromCodePoint(code) : "";
        this.i += escape[0].length;
      } else {
        const c = s[this.i + 1] ?? "";
        text += ({ n: "\n", t: "\t", r: "\r" } as Record<string, string>)[c] ?? c;
        this.i += 2;
      }
    }
    this.i++;
    this.append(mask(text.split("\0")[0]!)); // bash ends the string at a NUL
  }

  private backtick(quoted: boolean, cwd: string | undefined): void {
    const s = this.s;
    let end = this.i + 1;
    while (end < s.length && s[end] !== "`") end += s[end] === "\\" ? 2 : 1;
    if (end >= s.length) {
      this.i++; // unterminated: read the rest as ordinary text
      return;
    }
    this.nested(s.slice(this.i + 1, end).replace(quoted ? /\\([`\\$"])/g : /\\([`\\$])/g, "$1"), cwd);
    this.i = end + 1;
    this.append(DYNAMIC);
  }

  private nested(script: string, cwd: string | undefined, close?: ")"): string | undefined {
    return new Reader(script, this.home, this.out, this.budget, this.depth).list(close, cwd, false);
  }

  /** Read the shell code passed to `bash -c`, `eval` and the like. Returns the
   * working directory after it, which only `eval` can change. */
  private nestedShell(words: ShellWord[], cwd: string | undefined): string | undefined {
    const at = words.findIndex((w) => {
      const name = commandName(w.text);
      return w.redirect === undefined && (name === "eval" || SHELLS.has(name));
    });
    if (at < 0) return cwd;
    this.lineHasShell = true;
    if (commandName(words[at]!.text) === "eval") {
      const args = words.slice(at + 1).filter((w) => w.redirect === undefined);
      return args.length > 0 ? this.nested(args.map((w) => unmask(w.text)).join(" "), cwd) : cwd;
    }
    for (const { text, redirect } of words) {
      const code = unmask(text);
      if ((redirect === undefined || redirect === "<<<") && /[\s<>{;&|$`(]/.test(code)) this.nested(code, cwd);
    }
    return cwd;
  }

  /** Skip a heredoc body. Fed to a shell it is code; otherwise only the
   * substitutions of an unquoted one run. */
  private heredocBody(doc: Heredoc, isCode: boolean, cwd: string | undefined): void {
    const key = `${doc.stripTabs}${doc.delimiter}`;
    if (this.unclosed.has(key)) return;
    const s = this.s;
    const start = this.i;
    let at = start;
    let beforeParen: number | undefined;
    while (at < s.length) {
      this.step();
      const newline = s.indexOf("\n", at);
      const end = newline < 0 ? s.length : newline;
      const line = doc.stripTabs ? s.slice(at, end).replace(/^\t+/, "") : s.slice(at, end);
      if (line === doc.delimiter) {
        this.readHeredoc(s.slice(start, at), doc.quoted, isCode, cwd);
        this.i = Math.min(end + 1, s.length);
        return;
      }
      if (beforeParen === undefined && line.startsWith(`${doc.delimiter})`)) beforeParen = at;
      at = end + 1;
    }
    if (beforeParen !== undefined) {
      // `EOF)`: bash 5 ends the heredoc here when no line holds the delimiter alone.
      this.readHeredoc(s.slice(start, beforeParen), doc.quoted, isCode, cwd);
      this.i = s.indexOf(")", beforeParen + doc.delimiter.length);
      return;
    }
    // No closing delimiter: keep reading the rest as commands (fail-closed).
    this.unclosed.add(key);
    if (this.unclosed.size > MAX_OPEN_HEREDOCS) throw new TooComplexError();
  }

  private readHeredoc(body: string, quoted: boolean, isCode: boolean, cwd: string | undefined): void {
    if (isCode) this.nested(quoted ? body : body.replace(/\\\n/g, "").replace(/\\([$`\\])/g, "$1"), cwd);
    else if (!quoted) new Reader(body, this.home, this.out, this.budget, this.depth + 1).quotedUntil(undefined, cwd);
  }

  /** The working directory after a `cd`, `pushd` or `popd`. */
  private cwdAfter(words: ShellWord[], cwd: string | undefined): string | undefined {
    const at = commandIndex(words);
    const name = words[at]!.text;
    if (name === "popd") return this.dirs.length > 0 ? this.dirs.pop() : cwd;
    if (name === "pushd") this.dirs.push(cwd);
    const args = words.slice(at + 1).filter((w) => w.redirect === undefined);
    const target = args.find((w) => !/^-[LPe@-]+$/.test(w.text))?.text;
    if (target === undefined && name === "pushd") {
      this.dirs.pop(); // `pushd` alone swaps the two latest folders
      const previous = this.dirs.pop();
      this.dirs.push(cwd);
      return previous;
    }
    if (target === undefined) return mask(this.home);
    if (target === "") return cwd;
    if (target === "-" || /^[+-]\d+$/.test(target) || target.includes(DYNAMIC)) return undefined;
    return absolutePath(target, cwd);
  }

  /** `{a,b}` expansion of one word. `{a..b}` sequences are left as text. */
  private expandBraces(word: string): string[] {
    const done: string[] = [];
    const pending = [word];
    while (pending.length > 0) {
      const text = pending.pop()!;
      const group = firstBraceGroup(text);
      if (group === undefined) {
        done.push(text);
        continue;
      }
      const head = text.slice(0, group.start);
      const tail = text.slice(group.end + 1);
      for (let k = group.cuts.length - 2; k >= 0; k--) {
        const expanded = head + text.slice(group.cuts[k]! + 1, group.cuts[k + 1]) + tail;
        this.budget.braceChars -= expanded.length;
        if (this.budget.braceChars < 0) throw new TooComplexError();
        pending.push(expanded);
      }
    }
    return done;
  }

  /** `~`, `~/…`, `~+` and `~<this user>`, at the start or after `=` or `:`. */
  private expandTilde(word: string, cwd: string | undefined): string {
    return word.replace(/(^|[=:])~(\+|[A-Za-z_][\w.-]*)?(?=$|[/:])/g, (_all, before: string, who?: string) => {
      if (who === undefined || who === basename(this.home)) return before + mask(this.home);
      return before + (who === "+" && cwd !== undefined ? cwd : DYNAMIC);
    });
  }
}

/** The first `{…}` with a comma at its own level: `cuts` holds the offsets of
 * its opening brace, those commas and its closing brace. */
function firstBraceGroup(s: string): { start: number; end: number; cuts: number[] } | undefined {
  const stack: number[][] = [];
  let best: number[] | undefined;
  for (let i = s.indexOf("{"); i >= 0 && i < s.length; i++) {
    const c = s[i];
    if (c === "{") stack.push([i]);
    else if (c === ",") stack.at(-1)?.push(i);
    else if (c === "}") {
      const cuts = stack.pop();
      if (cuts !== undefined && cuts.length > 1 && (best === undefined || cuts[0]! < best[0]!)) best = [...cuts, i];
      if (stack.length === 0 && best !== undefined) break;
    }
  }
  return best && { start: best[0]!, end: best.at(-1)!, cuts: best };
}

export const hasGlob = (text: string): boolean => /[*?[]/.test(text);

/** Absolute form of `path` (both masked); undefined when it depends on an unknown value. */
export function absolutePath(path: string, cwd: string | undefined): string | undefined {
  if (path === "" || path.startsWith(DYNAMIC)) return undefined;
  if (!isAbsolute(path) && cwd === undefined) return undefined;
  const abs = resolve(cwd ?? "/", path);
  // Past PATH_MAX the kernel rejects it, so it names no file.
  return abs.length > PATH_MAX && !hasGlob(abs) ? undefined : abs;
}

/** Does glob segment `pattern` (masked) match file name `name`? As in bash, a
 * leading dot is matched only by a literal dot. Runs in O(pattern × name). */
export function globSegmentMatches(pattern: string, name: string): boolean {
  if (name.startsWith(".") && !pattern.startsWith(".")) return false;
  if (pattern.length > MAX_GLOB_SEGMENT) return true; // too long to be a real name: assume it matches
  let states = new Set([0]);
  for (let p = 0; p < pattern.length && states.size > 0; p++) {
    const c = pattern[p]!;
    const next = new Set<number>();
    if (c === "*") {
      for (let k = Math.min(...states); k <= name.length; k++) next.add(k);
    } else {
      let accepts = (ch: string): boolean => c === "?" || ch === unmask(c);
      const close = c === "[" ? bracketEnd(pattern, p) : -1;
      if (close > 0) {
        const body = pattern.slice(p + 1, close);
        accepts = (ch) => bracketMatches(body, ch);
        p = close;
      }
      for (const k of states) if (k < name.length && accepts(name[k]!)) next.add(k + 1);
    }
    states = next;
  }
  return states.has(name.length);
}

/** Offset of the `]` closing the bracket at `from`, or -1. A `]` right after
 * the opening, or closing a class such as `[:alpha:]` or `[=a=]`, does not close it. */
function bracketEnd(pattern: string, from: number): number {
  let i = from + (/[!^]/.test(pattern[from + 1] ?? "") ? 2 : 1);
  if (pattern[i] === "]") i++;
  while (i < pattern.length && pattern[i] !== "]") {
    const kind = pattern[i] === "[" && /[:=.]/.test(pattern[i + 1] ?? "") ? pattern[i + 1] : undefined;
    const classEnd = kind === undefined ? -1 : pattern.indexOf(`${kind}]`, i + 2);
    i = classEnd < 0 ? i + 1 : classEnd + 2;
  }
  return i < pattern.length ? i : -1;
}

function bracketMatches(body: string, ch: string): boolean {
  // A character class (`[[:alpha:]]`, `[[=a=]]`) is not modelled: assume it matches.
  if (/\[[:=.]/.test(body)) return true;
  const negated = /^[!^]/.test(body);
  const set = unmask(negated ? body.slice(1) : body);
  let found = false;
  for (let k = 0; k < set.length; k++) {
    if (set[k + 1] === "-" && k + 2 < set.length) {
      if (set[k]! <= ch && ch <= set[k + 2]!) found = true;
      k += 2;
    } else if (set[k] === ch) found = true;
  }
  return found !== negated;
}
