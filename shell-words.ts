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

/** Stands for `$PWD` and `~+`. See {@link inFolder}. */
const HERE = "\uFDDE";

/** Its message says which bound was passed, for the block reason. */
export class TooComplexError extends Error {}

const tooDeep = () => new TooComplexError("nested too deeply");

export type ShellWord = {
  /** Quotes removed, `~` and braces expanded; quoted special characters are
   * masked (see {@link unmask}) so they are not read as globs. */
  text: string;
  /** The redirect operator this word is the target of. */
  redirect?: "<" | ">" | "<<<";
  /** Part of the regex after `=~`. */
  regex?: true;
};

export type SimpleCommand = {
  words: ShellWord[];
  /** Every folder it may run in, after the `cd`s before it. */
  cwds: Cwds;
};

/** Folders the shell may be in, masked like a word, and a glob where a `cd`
 * target was one; undefined stands for an unknown one. */
export type Cwds = readonly (string | undefined)[];

const MAX_DEPTH = 32;
/** Compound commands, functions and prefixes inside one another. */
const MAX_COMPOUNDS = 200;
/** Distinct heredoc delimiters that may be missing (each costs a full scan). */
const MAX_OPEN_HEREDOCS = 32;
const PATH_MAX = 4096;
/** Checks allowed in folders beyond a command's first one. One check is one part of
 * a word in one folder with a short path, about ten microseconds. */
const MAX_FOLDER_CHECKS = 100_000;
/** What a glob costs, in checks. */
const GLOB_CHECKS = 6;
/** How many times as much a word of an `rm` costs. */
const RM_COST = 4;
/** What starts a redirect after a compound command: `2>`, `{fd}>`, `<`, `&>`. Nothing
 * else may follow one but an operator, so this need not read the whole redirect. */
const GROUP_REDIRECT = /[\d{<>]|&(?:\\\n)*>/y;
/** File names are at most 255 bytes. */
const MAX_GLOB_SEGMENT = 256;
/** Reader steps allowed per input character. One pass needs at most one; nested
 * shell code and unterminated quotes are read again. */
const STEPS_PER_CHAR = 16;
/** Characters one command may produce by brace expansion. */
const MAX_BRACE_CHARS = 1 << 18;

/** Commands whose arguments are themselves shell code. */
const SHELLS = new Set(["sh", "ash", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "su", "trap", "watch"]);
/** The ones that take code after `-c`. Not `fish`, where `eval (cat)` runs the input. */
const DASH_C_SHELLS = new Set(["sh", "ash", "bash", "zsh", "dash", "ksh", "su"]);
/** How many words after a shell are looked at for `-c` and its code. */
const MAX_SHELL_ARGS = 64;
/** Commands that run none of their arguments, so `mkdir -p "$X"` is harmless and `sudo $X` may be `sudo bash`.
 * The last three stand for a header or an array (see {@link Reader.simple}). */
const RUNS_NO_ARGUMENT = new Set(["cat", "tee", "mkdir", "cd", "touch", "chmod", "chown", "rm", "cp", "mv", "ls", "echo", "printf", "test", "[", "[[", "for", "case", "array"]);
/** Commands that print their input, so `bash -c "$(cat <<EOF …)"` runs the heredoc. */
const COPIERS = new Set(["cat", "tee", "sed", "envsubst"]);
/** Commands that leave a shell, function or loop, and the numbers they surely take. */
const JUMPS = new Map([["exit", /^\d{1,3}$/], ["return", /^\d{1,3}$/], ["break", /^[1-9]$/], ["continue", /^[1-9]$/]]);
/** With one of these anywhere in the command, no jump is trusted: it may be redefined or
 * skipped, or bash may read a word as another (`return\r`, `ret\<newline>urn`, `else` and a
 * non-breaking space). `enable` is looked for in {@link Reader.effect}. */
const DISTRUST_JUMPS = /[^\S \t\n]|\S\\\n|(?<![\w./-])alias(?![\w.:-])|BASH_ALIASES|BASH_FUNC_/i;
const distrustsJumps = (command: string): boolean =>
  DISTRUST_JUMPS.test(command) || (/trap/.test(command) && /DEBUG/i.test(command));
/** Words that may precede the command word of a simple command. */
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

/** Index of the command word, past the prefixes that run the rest unchanged:
 * `rtk`, `rtk proxy` and `mise exec --`. -1 when there is none. */
export function programIndex(words: ShellWord[]): number {
  let at = commandIndex(words);
  const word = (i: number): string | undefined => (words[i]?.redirect === undefined ? words[i]?.text : undefined);
  for (;;) {
    let next = at;
    if (word(at) === "rtk" && word(at + 1) === "test") return at; // runs a test command
    if (word(at) === "rtk") next = /^(?:proxy|bypass)$/.test(word(at + 1) ?? "") ? at + 2 : at + 1;
    else if (word(at) === "mise" && /^(?:exec|x)$/.test(word(at + 1) ?? "")) {
      next = at + 2;
      while (/^\w[\w.:/-]*@[\w.:/-]*$/.test(word(next) ?? "")) next++; // `node@22`
      next = word(next) === "--" ? next + 1 : at;
    }
    if (next === at || word(next) === undefined || word(next)!.startsWith("-")) return at;
    at = next;
  }
}

/** Every simple command in `command`, including those in substitutions,
 * subshells, `bash -c`/`eval` strings and heredocs fed to a shell. */
export function readShell(command: string, home: string, cwd: string | undefined): SimpleCommand[] {
  const ends = { atParen: true, used: false };
  const out = readWith(ends, command, home, cwd);
  // Bash 3.2 and 5 don't always agree on that end, so read it the other way too.
  return ends.used ? out.concat(readWith({ atParen: false, used: false }, command, home, cwd)) : out;
}

function readWith(ends: Budget["ends"], command: string, home: string, cwd: string | undefined): SimpleCommand[] {
  const redefined = new Set(distrustsJumps(command) ? JUMPS.keys() : []);
  for (;;) {
    const known = redefined.size;
    const out: SimpleCommand[] = [];
    new Reader(command, home, out, {
      braceChars: MAX_BRACE_CHARS,
      steps: 10_000 + STEPS_PER_CHAR * command.length,
      folderChecks: MAX_FOLDER_CHECKS,
      redefined,
      shellFunctions: new Set(),
      ends,
    }, 0).list(
      [cwd === undefined ? undefined : mask(cwd)],
    );
    if (redefined.size === known) return out;
    // `exit() { …; }` also counts for an `exit` before it: read again, knowing that.
  }
}

/** Where the shell may be after a command: when it succeeded, when it failed, and
 * when the next one runs whatever happened. Empty after `exit`. */
type Flow = {
  ok: Cwds;
  fail: Cwds;
  next: Cwds;
  /** Only commands assumed to work unless `||` or `if` asks: `cd`, `mkdir` and
   * `git clone`, joined by `&&`. */
  assumed?: boolean;
};

const stay = (cwds: Cwds): Flow => ({ ok: cwds, fail: cwds, next: cwds });

/** What ends a list: an unquoted `)`, or one of these words in command position
 * (`;;` also stands for `;&` and `;;&`). */
type End = { close?: boolean; stops?: readonly string[] };

/** The `pushd` stack, newest first. */
type Dirs = { cwds: Cwds; below: Dirs } | undefined;

/** What is left of the work one command may cost, shared by nested readers. */
type Budget = {
  braceChars: number;
  steps: number;
  folderChecks: number;
  /** The {@link JUMPS} not to trust anywhere, because the command redefines them or
   * because of {@link Reader.ranInSubshell}. */
  readonly redefined: Set<string>;
  /** Functions that run shell code. */
  readonly shellFunctions: Set<string>;
  /** Whether {@link closesParen} ends a heredoc before its delimiter line, and whether it did. */
  readonly ends: { readonly atParen: boolean; used: boolean };
};

/** How many {@link JUMPS} were read, how many of them may not run, and how many are
 * `break` or `continue`. */
type JumpCount = { all: number; unsure: number; ofLoop: number };
const noJumps = (): JumpCount => ({ all: 0, unsure: 0, ofLoop: 0 });

/** `isCode` when it feeds a shell, which may show only after its `body` was passed.
 * `copied` when it is given to one of {@link COPIERS}; `before` is what the word around its
 * substitution holds so far. */
type Heredoc = { delimiter: string; quoted: boolean; stripTabs: boolean; cwds: Cwds; isCode: boolean; copied?: boolean; before?: string; body?: string };

class Reader {
  private i = 0;
  private word = "";
  /** A word is open, even if empty (`''`). */
  private open = false;
  /** Inside `((…))`, where `<<` is a shift. */
  private arithmetic = false;
  /** An unterminated `"` was found: later ones are dropped, not read as quotes. */
  private ignoreDoubleQuotes = false;
  /** The same for an unterminated `${`. */
  private ignoreParameters = false;
  /** A `[[` without its `]]` was found: later ones are read as plain words. */
  private openTests = false;
  /** Open `$(…)`, `<(…)` and `>(…)`. */
  private substitutions = 0;
  /** Heredocs opened so far, and those whose body starts after the current line. */
  private readonly heredocs: Heredoc[] = [];
  /** The heredocs in the substitutions of a word. */
  private readonly inWord = new WeakMap<ShellWord, Heredoc[]>();
  private pending: Heredoc[] = [];
  private dirs: Dirs;
  /** Where `break` and `continue` left the loop being read, where `break 2` left
   * the ones around it, and where `return` left the function. */
  private breaks: Cwds = [];
  private farBreaks: Cwds = [];
  private returns: Cwds = [];
  /** Open loops in this subshell or function: in bash 5, `break` does nothing outside one. */
  private loops = 0;
  private functions = 0;
  /** In `eval` code, the loops and functions around it. */
  private outerLoops = 0;
  private outerFunctions = 0;
  /** Jumps out of what is being read, and those that only end the current loop. */
  private jumps: JumpCount = noJumps();
  private loopJumps: JumpCount = noJumps();
  /** How many commands so far run shell code. */
  private shells = 0;
  private compounds = 0;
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
    if (depth > MAX_DEPTH) throw tooDeep();
  }

  /** Read commands up to `end` or the end of the text. */
  list(start: Cwds, end: End = {}): Flow & { stop?: string } {
    if (++this.depth > MAX_DEPTH) throw tooDeep();
    const saved = { word: this.word, open: this.open };
    this.word = "";
    this.open = false;
    let cwds = start;
    let last = stay(start);
    let exited = false;
    let stop: string | undefined;
    const s = this.s;
    while (this.i < s.length) {
      this.step();
      this.blanks();
      const c = s[this.i];
      if (c === undefined) break;
      if (c === "\n") {
        this.newline();
        continue;
      }
      if (c === ")") {
        this.i++;
        if (end.close) break;
        continue;
      }
      if (c === ";") {
        const arm = /^;(?:;&|;|&)/.exec(s.slice(this.i, this.i + 3))?.[0];
        this.i += arm?.length ?? 1;
        if (arm === undefined || !end.stops?.includes(";;")) continue;
        stop = arm;
        break;
      }
      const word = this.peekWord();
      if (end.stops?.includes(word)) {
        this.i += word.length;
        stop = word;
        break;
      }
      const from = this.i;
      const dirs = this.dirs;
      const before = this.jumpCount();
      last = this.andOr(cwds);
      if (s[this.i] === "&" && s[this.i + 1] !== "&") {
        this.i++;
        this.ranInSubshell(before);
        this.dirs = dirs;
        last = stay(cwds); // it ran in the background
      }
      if (last.next.length === 0) exited = true; // the rest is still checked
      else cwds = last.next;
      if (this.i === from) this.i++; // a stray operator
    }
    this.word = saved.word;
    this.open = saved.open;
    this.depth--;
    return exited ? { ok: [], fail: [], next: [], stop } : { ok: last.ok, fail: last.fail, next: cwds, stop };
  }

  /** `a && b || c`, left to right. */
  private andOr(cwds: Cwds): Flow {
    let left = this.pipeline(cwds);
    for (;;) {
      this.blanks();
      const op = this.s.slice(this.i, this.i + 2);
      if (op !== "&&" && op !== "||") return left;
      this.i += 2;
      this.lines();
      const from = op === "&&" ? left.ok : left.fail;
      const before = this.jumpCount();
      const right = this.pipeline(from.length > 0 ? from : cwds);
      // `cd x && return >log`: what follows runs when the `cd` failed, or when the `return` did.
      const unsure = this.jumpCount().unsure > before.unsure;
      if (from.length === 0) continue; // `exit && x`: x never runs
      left =
        op === "&&"
          ? {
              ok: right.ok,
              fail: this.union(left.fail, right.fail),
              // `mkdir x && exit`: what follows runs only when mkdir failed.
              next: this.union(
                unsure || right.next.length === 0 ? left.fail : [],
                left.assumed ? [] : left.next,
                right.next,
              ),
              assumed: left.assumed && right.assumed,
            }
          : { ok: this.union(left.ok, right.ok), fail: right.fail, next: this.union(left.ok, right.next) };
    }
  }

  /** `a | b`: each part runs in a subshell, so a `cd` in it does not last. */
  private pipeline(cwds: Cwds): Flow {
    this.blanks();
    let inverted = false;
    while (this.peekWord() === "!") {
      this.i++;
      this.blanks();
      inverted = !inverted;
    }
    const dirs = this.dirs;
    const before = this.jumpCount();
    const saved = [{ ...this.jumps }, { ...this.loopJumps }] as const;
    let piped = this.heredocs.length;
    let flow = this.command(cwds);
    if (inverted) flow = this.ifSkipped(flow, before, cwds);
    this.blanks();
    if (this.s[this.i] === "|" && this.s[this.i + 1] !== "|") {
      this.ranInSubshell(before);
      [this.jumps, this.loopJumps] = saved;
    }
    while (this.s[this.i] === "|" && this.s[this.i + 1] !== "|") {
      this.step();
      this.i += this.s[this.i + 1] === "&" ? 2 : 1;
      this.lines();
      this.dirs = dirs;
      const { shells } = this;
      const fed = this.heredocs.length;
      this.outsideLoops(() => this.command(cwds));
      if (this.shells > shells) {
        this.readAsCode(piped, fed);
        piped = fed;
      }
      this.blanks();
      this.dirs = dirs;
      flow = stay(cwds);
    }
    return inverted ? { ok: flow.fail, fail: flow.ok, next: flow.next } : flow;
  }

  private command(cwds: Cwds): Flow {
    if (++this.compounds > MAX_COMPOUNDS) throw tooDeep();
    const { shells } = this;
    const first = this.heredocs.length;
    const before = this.jumpCount();
    this.blanks();
    const compound = this.compound(cwds);
    const simple = compound === undefined ? this.simple(cwds) : undefined;
    this.compounds--;
    if (compound === undefined) return simple!;
    // What may follow a compound command: redirects, for every command in it.
    this.blanks();
    GROUP_REDIRECT.lastIndex = this.i;
    if (GROUP_REDIRECT.test(this.s)) {
      const inside = { shells: this.shells, heredocs: this.heredocs.length };
      this.simple(this.union(cwds, compound.next, compound.inside ?? []));
      // `{ … bash; } <<EOF`, and `{ cat <<EOF; } > >(bash)`.
      if (this.shells > inside.shells) this.readAsCode(first);
      else if (this.shells > shells) this.readAsCode(inside.heredocs);
      // When a redirect fails, nothing in the group runs. Any redirect may fail.
      return this.ifSkipped(compound, before, cwds);
    }
    return compound;
  }

  /** Jumps read so far; `left` counts those that leave more than the current loop. */
  private jumpCount(): JumpCount & { left: number } {
    return { left: this.jumps.all, all: this.jumps.all + this.loopJumps.all, unsure: this.jumps.unsure + this.loopJumps.unsure, ofLoop: this.jumps.ofLoop + this.loopJumps.ofLoop };
  }

  /** What was read since `before` runs in a subshell, which shows only after it. There
   * `break` may do nothing: read again, trusting none. */
  private ranInSubshell(before: JumpCount): void {
    if (this.jumpCount().ofLoop > before.ofLoop) this.budget.redefined.add("break").add("continue");
  }

  /** `flow`, or staying in `cwds` when a jump was read since `before`: it may not have run. */
  private ifSkipped(flow: Flow, before: JumpCount & { left: number }, cwds: Cwds): Flow {
    if (this.jumpCount().all === before.all) return flow;
    (this.jumps.all > before.left ? this.jumps : this.loopJumps).unsure++;
    return { ok: this.union(flow.ok, cwds), fail: this.union(flow.fail, cwds), next: this.union(flow.next, cwds) };
  }

  /** Read a compound command, or nothing when a simple one starts here. `inside`
   * is where a subshell moved to. */
  private compound(cwds: Cwds): (Flow & { inside?: Cwds }) | undefined {
    const s = this.s;
    if (s[this.i] === "(") {
      this.i++;
      return { ...stay(cwds), inside: this.subshell(cwds, this.arithmetic || s[this.i] === "(") };
    }
    const word = this.peekWord();
    switch (word) {
      case "time": {
        this.i += word.length;
        this.blanks();
        while (this.peekWord().startsWith("-")) {
          this.i += this.peekWord().length;
          this.blanks();
        }
        // In macOS's bash 3.2, `if time cd x` leaves the shell where it was.
        const before = this.jumpCount();
        const timed = this.ifSkipped(this.command(cwds), before, cwds);
        return { ok: this.union(timed.ok, cwds), fail: this.union(timed.fail, cwds), next: this.union(timed.next, cwds) };
      }
      case "[[":
        return this.test(cwds);
      case "{": {
        this.i++;
        const body = this.list(cwds, { stops: ["}"] });
        return { ok: body.next, fail: this.union(body.fail, body.next), next: body.next };
      }
      case "if":
        this.i += word.length;
        return this.ifBranches(cwds);
      case "while":
      case "until": {
        this.i += word.length;
        return stay(
          this.leaving(() => {
            const test = this.list(cwds, { stops: ["do", "done"] });
            const [enter, leave] = word === "while" ? [test.ok, test.fail] : [test.fail, test.ok];
            if (test.stop !== "do") return this.union(leave, cwds);
            return this.union(leave, this.list(enter.length > 0 ? enter : cwds, { stops: ["done"] }).next);
          }),
        );
      }
      case "for":
      case "select":
        this.i += word.length;
        this.blanks();
        if (s[this.i] === "(") {
          this.i++;
          this.subshell(cwds, true); // `for ((…))`
        } else {
          this.skipWord();
          this.lines();
          if (this.peekWord() === "in") this.simple(cwds, "for"); // the words may name paths
        }
        this.separators();
        if (this.peekWord() === "do") {
          this.i += 2;
          return stay(this.union(cwds, this.loopBody(cwds, "done")));
        }
        if (this.peekWord() !== "{") return stay(cwds);
        this.i++;
        return stay(this.union(cwds, this.loopBody(cwds, "}")));
      case "coproc":
        this.i += word.length;
        this.blanks();
        if (/^\w+\s+[{(]/.test(s.slice(this.i, this.i + 80))) this.skipWord();
        this.contained(() => {
          this.command(cwds);
          this.ranInSubshell(noJumps());
        });
        return stay(cwds);
      case "case":
        return this.caseArms(cwds);
      case "function": {
        this.i += word.length;
        this.blanks();
        const from = this.i;
        this.skipWord();
        const name = s.slice(from, this.i).replace(/[\\'"\n]/g, "");
        this.redefines(name);
        this.blanks();
        this.emptyParentheses();
        return this.functionBody(cwds, name);
      }
      default:
        return undefined;
    }
  }

  /** `[[ … ]]`, where `(`, `|`, `<` and `#` are not shell syntax. Nothing is read
   * when it does not end. */
  private test(cwds: Cwds): Flow | undefined {
    const s = this.s;
    const start = this.i;
    if (this.openTests) return undefined;
    const words: ShellWord[] = [{ text: "[[" }];
    // Reading the operand of `=~`: whether any of it was read, and how many `(` are open.
    // Inside those, blanks and `&&` belong to it.
    let regex: { begun: boolean; parentheses: number } | undefined;
    const endWord = (c: string): void => {
      const text = this.expandTilde(this.word);
      if (this.open) words.push(regex === undefined ? { text } : { text, regex: true });
      if (regex !== undefined) {
        regex.begun ||= this.open || /[()|]/.test(c);
        if (c === "(") regex.parentheses++;
        else if (c === ")") regex.parentheses--;
        else if (regex.begun && regex.parentheses <= 0 && c !== "|") regex = undefined;
      } else if (this.word === "=~") {
        regex = { begun: c === "(", parentheses: c === "(" ? 1 : 0 };
      }
      this.word = "";
      this.open = false;
    };
    this.i += 2;
    while (this.i < s.length) {
      this.step();
      if (!this.open && this.peekWord() === "]]") {
        this.i += 2;
        this.emit(words, cwds);
        return stay(cwds);
      }
      if (/[\s()|&<>;]/.test(s[this.i]!)) {
        endWord(s[this.i]!);
        this.i++;
      } else {
        this.wordPart(cwds);
      }
    }
    this.openTests = true;
    this.word = "";
    this.open = false;
    this.i = start;
    return undefined;
  }

  private loopBody(cwds: Cwds, stop: string): Cwds {
    return this.leaving(() => this.list(cwds, { stops: [stop] }).next);
  }

  /** Read a loop; returns where the shell may be after it, with the places it was
   * left early. */
  private leaving(read: () => Cwds): Cwds {
    const { breaks: outer, loopJumps } = this;
    this.breaks = [];
    this.loopJumps = noJumps();
    this.loops++;
    const ends = this.union(read(), this.breaks);
    this.loops--;
    this.loopJumps = loopJumps;
    this.breaks = this.union(outer, this.farBreaks);
    if (this.loops === 0 && this.functions === 0) this.farBreaks = [];
    return ends;
  }

  /** Read what bash 5 runs as if no loop were open. */
  private outsideLoops<T>(read: () => T): T {
    const outer = { loops: this.loops, farBreaks: this.farBreaks };
    this.loops = 0;
    const result = this.contained(read);
    this.loops = outer.loops;
    this.farBreaks = outer.farBreaks;
    return result;
  }

  /** Read what no jump can leave. */
  private contained<T>(read: () => T): T {
    const outer = [this.jumps, this.loopJumps] as const;
    this.jumps = noJumps();
    this.loopJumps = noJumps();
    const result = read();
    [this.jumps, this.loopJumps] = outer;
    return result;
  }

  /** Read up to the closing `)`; returns where the subshell ended. */
  private subshell(cwds: Cwds, arithmetic: boolean): Cwds {
    const outer = { dirs: this.dirs, arithmetic: this.arithmetic };
    this.arithmetic = arithmetic;
    const { next } = this.outsideLoops(() => this.list(cwds, { close: true }));
    this.dirs = outer.dirs;
    this.arithmetic = outer.arithmetic;
    return next;
  }

  /** `$(…)`, `<(…)` or `>(…)`. Bash versions differ on which lines are the body of a heredoc
   * that has none before the `)`, and of one from before the substitution when a line ends in
   * it. Bash 3.2 may run those lines, so they count as code. */
  private substitution(cwds: Cwds, arithmetic: boolean): void {
    const outer = this.pending;
    const before = outer.length;
    this.substitutions++;
    this.subshell(cwds, arithmetic);
    this.substitutions--;
    let unclear: Heredoc[] = [];
    if (this.pending !== outer) unclear = [...outer.slice(0, before), ...this.pending];
    else if (outer.length > before) unclear = outer;
    for (const doc of unclear) {
      this.step();
      this.readHeredoc(doc, true);
    }
  }

  /** After `if` or `elif`, up to `fi`. */
  private ifBranches(cwds: Cwds): Flow {
    if (++this.compounds > MAX_COMPOUNDS) throw tooDeep();
    const test = this.list(cwds, { stops: ["then", "fi"] });
    if (test.stop !== "then") {
      this.compounds--;
      return stay(this.union(cwds, test.next));
    }
    const yes = this.list(test.ok.length > 0 ? test.ok : cwds, { stops: ["elif", "else", "fi"] });
    const otherwise = test.fail.length > 0 ? test.fail : cwds;
    let no: Cwds = test.fail;
    if (yes.stop === "elif") no = this.ifBranches(otherwise).next;
    else if (yes.stop === "else") no = this.list(otherwise, { stops: ["fi"] }).next;
    this.compounds--;
    return stay(this.union(test.ok.length > 0 ? yes.next : [], no));
  }

  /** `case word in pattern) … ;; esac` */
  private caseArms(cwds: Cwds): Flow {
    const s = this.s;
    this.simple(cwds, "case");
    this.lines();
    if (this.peekWord() === "in") this.i += 2; // `in` on its own line
    let after: Cwds = [];
    let matchesAll = false;
    let from = cwds;
    while (this.i < s.length) {
      this.step();
      this.separators();
      if (this.peekWord() === "esac") {
        this.i += 4;
        break;
      }
      const start = this.i;
      if (s[this.i] === "(") this.i++;
      // Up to the `)` that ends the pattern, past those of `@(a|b)`.
      for (let depth = 0; this.i < s.length; ) {
        this.step();
        const c = s[this.i]!;
        if (c === "(") depth++;
        else if (c === ")" && depth-- === 0) break;
        if (/[\s()|;&<>]/.test(c)) this.i++;
        else this.wordPart(cwds);
      }
      if (/^\(?\s*\*\s*$/.test(s.slice(start, Math.min(this.i, start + 64)))) matchesAll = true;
      this.word = "";
      this.open = false;
      this.i++;
      const arm = this.list(from, { stops: [";;", "esac"] });
      after = this.union(after, arm.next);
      if (arm.stop === undefined || arm.stop === "esac") break;
      if (arm.stop !== ";;") from = this.union(from, arm.next); // `;&` and `;;&` go on into a later arm
    }
    return stay(matchesAll ? after : this.union(cwds, after));
  }

  /** A function may be called later, so a `cd` in it may or may not have run. */
  private functionBody(cwds: Cwds, name: string): Flow {
    this.lines();
    const { shells } = this;
    const outer = this.returns;
    this.returns = [];
    this.functions++;
    let far: Cwds = [];
    const ends = this.outsideLoops(() => {
      const { next } = this.command(cwds);
      far = this.farBreaks;
      return next;
    });
    this.functions--;
    if (this.shells > shells) this.budget.shellFunctions.add(name);
    if (this.loops > 0 || this.functions > 0) this.farBreaks = this.union(this.farBreaks, far);
    const after = this.union(cwds, ends, this.returns);
    this.returns = outer;
    return stay(after);
  }

  /** A simple command: its words up to an unquoted separator. The header of a
   * `for` or `case` and the items of an array are read the same way, but only as
   * words that may name paths. */
  private simple(cwds: Cwds, header?: "for" | "case" | "array"): Flow {
    const s = this.s;
    const words: ShellWord[] = header === undefined || header === "case" ? [] : [{ text: header }];
    let redirect: ShellWord["redirect"];
    let heredoc: { stripTabs: boolean; from: number } | undefined;
    let redirected = false;
    const own: Heredoc[] = [];
    let feedsShell = false; // `> >(bash)`
    let opened = this.heredocs.length;
    const endWord = (): void => {
      if (!this.open) return;
      if (heredoc !== undefined) {
        const quoted = /['"\\]/.test(s.slice(heredoc.from, this.i).replace(/\\\n/g, ""));
        const doc = { delimiter: unmask(this.word), quoted, stripTabs: heredoc.stripTabs, cwds, isCode: false };
        this.pending.push(doc);
        this.heredocs.push(doc);
        own.push(doc);
      } else {
        const docs = this.heredocs.slice(opened);
        for (const text of this.expandBraces(this.word)) {
          const word = { text: this.expandTilde(text), redirect };
          words.push(word);
          if (docs.length > 0) this.inWord.set(word, docs);
        }
      }
      opened = this.heredocs.length;
      this.word = "";
      this.open = false;
      redirect = undefined;
      heredoc = undefined;
    };

    while (this.i < s.length) {
      this.step();
      const c = s[this.i]!;
      const next = s[this.i + 1];
      if (c === " " || c === "\t" || c === "\r") {
        endWord();
        this.i++;
        if (header === "case" && words.length > 2 && words.at(-1)!.text === "in") break;
      } else if (c === "&" && next === ">") {
        endWord();
        this.i++;
      } else if (c === "\n" || c === ";" || c === "|" || c === "&" || c === ")") {
        break;
      } else if (c === "(") {
        const array = this.open && this.word.endsWith("=");
        endWord();
        if (header === "case" && words.length > 2 && words.at(-1)!.text === "in") break;
        if (!array && header === undefined && words.length === 1 && this.emptyParentheses()) {
          this.redefines(words[0]!.text);
          return this.functionBody(cwds, unmask(words[0]!.text));
        }
        this.i++;
        if (array) this.arrayItems(cwds);
        else this.subshell(cwds, this.arithmetic || s[this.i] === "(");
        if (/[^\s;&|)]/.test(s[this.i] ?? ")")) this.append(DYNAMIC); // the word goes on: `(a|b)#c`
      } else if ((c === "<" || c === ">") && next === "(") {
        this.i += 2;
        const { shells } = this;
        this.substitution(cwds, false);
        if (c === ">" && this.shells > shells) feedsShell = true;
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
        redirected = true;
        redirect = op === "<<<" ? op : c;
        if ((op === "<<" || op === "<<-") && !this.arithmetic) {
          while (s[this.i] === " " || s[this.i] === "\t") this.i++;
          heredoc = { stripTabs: op === "<<-", from: this.i };
        }
      } else if (c === "#" && !this.open) {
        this.comment();
      } else {
        this.wordPart(cwds);
      }
    }
    endWord();
    if (words.length === 0) return stay(cwds);
    if (own.length > 0 && words.some((w) => COPIERS.has(commandName(w.text)))) for (const doc of own) doc.copied = true;
    this.emit(words, cwds);
    if (header !== undefined) return stay(cwds);
    const { shells } = this;
    const flow = this.effect(words, cwds, redirected);
    if (feedsShell || this.shells > shells) for (const doc of own) this.readHeredoc(doc, true);
    return flow;
  }

  private emit(words: ShellWord[], cwds: Cwds): void {
    this.out.push({ words, cwds });
    const rm = words.some((w) => commandName(w.text) === "rm");
    let parts = 0;
    let globs = 0;
    for (const { text } of words) {
      parts += 1 + (text.length >> 6);
      let slashes = 0;
      for (const c of text) {
        if ("*?[".includes(c)) globs++;
        else if ("=:,;@<".includes(c)) parts++;
        else if (c === "/") slashes++;
      }
      parts += slashes >> 2;
      this.fillFolders(text, cwds);
    }
    const cost = rm ? RM_COST : 1;
    parts = cost * (parts + globs * GLOB_CHECKS);
    for (const [k, cwd] of cwds.entries()) this.checkFolders(parts * ((k > 0 ? 1 : 0) + ((cwd?.length ?? 0) >> 7)));
    if (rm) this.checkFolders(cost * globs);
    this.step();
  }

  /** Charge the text that filling in `$PWD` makes. */
  private fillFolders(text: string, cwds: Cwds): void {
    const times = text.split(HERE).length - 1;
    if (times > 0) for (const cwd of cwds) this.checkFolders((times * (cwd?.length ?? 0)) >> 6);
  }

  private checkFolders(count: number): void {
    this.budget.folderChecks -= count;
    if (this.budget.folderChecks < 0) throw new TooComplexError("its words would have to be checked in too many folders");
  }

  private union(...sets: Cwds[]): Cwds {
    const all = sets.flat();
    this.checkFolders(all.length >> 4);
    return [...new Set(all)];
  }

  /** The items of `name=(…)`, past the closing `)`. */
  private arrayItems(cwds: Cwds): void {
    while (this.i < this.s.length && this.s[this.i] !== ")") {
      const from = this.i;
      this.lines();
      if (this.s[this.i] !== ")") this.simple(cwds, "array");
      if (this.i === from) this.i++;
    }
    this.i++;
  }

  /** Where a simple command leaves the shell. */
  private effect(words: ShellWord[], cwds: Cwds, redirected: boolean): Flow {
    const at = commandIndex(words);
    const first = words[at]?.text ?? "";
    if (first === "cd" || first === "pushd" || first === "popd") {
      const after = this.cwdsAfter(words, cwds);
      return { ok: after, fail: cwds, next: after, assumed: true };
    }
    if (JUMPS.has(first)) return this.jump(first, words, cwds, redirected);
    // Spelled in a way that DISTRUST_JUMPS missed.
    if (words.some((w) => w.text === "alias" || w.text === "enable")) for (const { text } of words) this.redefines(text.split("=")[0]!);
    const program = programIndex(words);
    if (words[program]?.text === "mkdir" || (words[program]?.text === "git" && words[program + 1]?.text === "clone")) return { ...stay(cwds), assumed: true };
    for (const { text } of words) {
      const imported = /^BASH_FUNC_(\w+)/.exec(text)?.[1]; // how bash exports a function
      if (imported !== undefined) this.redefines(imported);
    }
    // What these read from a heredoc may be shell code.
    const execOnly = first === "exec" && /^(?:$|[{-])/.test(words.slice(at + 1).find((w) => w.redirect === undefined)?.text ?? "");
    if (execOnly || this.budget.shellFunctions.has(unmask(first))) this.shells++;
    const before = this.jumpCount();
    const flow = this.nestedShell(words, cwds);
    const certain = words[0]?.text === "eval" && !redirected;
    return certain ? flow : this.ifSkipped(flow, before, cwds); // `eval 'exit 1' >log`
  }

  /** `exit`, `return`, `break` and `continue`. Only the plain command, with a number
   * at most, is certain to run. What follows any other is read as if it may not have. */
  private jump(name: string, words: ShellWord[], cwds: Cwds, redirected: boolean): Flow {
    const args = words.slice(1);
    const plain = words[0]!.text === name && !redirected && args.length <= 1 && args.every((w) => JUMPS.get(name)!.test(w.text));
    const ofLoop = name === "break" || name === "continue";
    const inside = name === "exit" || (ofLoop ? this.loops > this.outerLoops : this.functions > this.outerFunctions);
    const certain = plain && inside && !this.budget.redefined.has(name);
    const near = ofLoop && this.loops > 0 && plain && (args[0]?.text ?? "1") === "1";
    const count = near ? this.loopJumps : this.jumps;
    count.all++;
    if (ofLoop) count.ofLoop++;
    if (!certain) count.unsure++;
    if (ofLoop && (this.loops > 0 || this.functions > 0)) {
      this.breaks = this.union(this.breaks, cwds);
      if (!near) this.farBreaks = this.union(this.farBreaks, cwds);
    }
    // In bash 3.2, `break` in a function, outside a loop, ends the function and the loop that calls it.
    if (this.functions > 0 && (name === "return" || (ofLoop && this.loops === 0))) this.returns = this.union(this.returns, cwds);
    return certain ? stay([]) : this.nestedShell(words, cwds);
  }

  /** Note a function or alias called `name` (masked), which may stand for one of {@link JUMPS}. */
  private redefines(name: string): void {
    const known = unmask(name);
    if (JUMPS.has(known)) this.budget.redefined.add(known);
    else if (name.includes(DYNAMIC) || hasGlob(name)) for (const jump of JUMPS.keys()) this.budget.redefined.add(jump);
  }

  /** The next word as written, without reading it. */
  private peekWord(): string {
    const word = /^[^\s;&|<>()]{0,9}/.exec(this.s.slice(this.i, this.i + 9))![0];
    // `do\<newline>` is `do`.
    return word.endsWith("\\") && this.s[this.i + word.length] === "\n" ? word.slice(0, -1) : word;
  }

  /** Pass the `()` of a function definition, if one is here. */
  private emptyParentheses(): boolean {
    const empty = /\((?:\s|\\\n)*\)/y;
    empty.lastIndex = this.i;
    if (!empty.test(this.s)) return false;
    this.i = empty.lastIndex;
    return true;
  }

  private skipWord(): void {
    for (let word = this.peekWord(); word !== ""; word = this.peekWord()) {
      this.step();
      this.i += word.length;
    }
  }

  private comment(): void {
    const end = this.s.indexOf("\n", this.i);
    this.i = end < 0 ? this.s.length : end;
  }

  /** Skip spaces, joined lines and a comment. */
  private blanks(): void {
    const s = this.s;
    for (;;) {
      const c = s[this.i];
      if (c === " " || c === "\t" || c === "\r") this.i++;
      else if (c === "\\" && s[this.i + 1] === "\n") this.i += 2;
      else break;
    }
    if (s[this.i] === "#") this.comment();
  }

  /** Skip blanks and line ends. */
  private lines(): void {
    for (this.blanks(); this.s[this.i] === "\n"; this.blanks()) {
      this.step();
      this.newline();
    }
  }

  /** Skip blanks, line ends and `;`. */
  private separators(): void {
    for (this.lines(); this.s[this.i] === ";"; this.lines()) {
      this.step();
      this.i++;
    }
  }

  /** Pass a line end and the heredoc bodies that start after it. */
  private newline(): void {
    this.i++;
    const docs = this.pending;
    this.pending = [];
    for (const doc of docs) this.heredocBody(doc);
  }

  /** The heredocs opened from number `from` up to `to` feed a shell. */
  private readAsCode(from: number, to = this.heredocs.length): void {
    for (const doc of this.heredocs.slice(from, to)) {
      this.step();
      this.readHeredoc(doc, true);
    }
  }

  private step(): void {
    if (--this.budget.steps < 0) throw new TooComplexError("too much nested text to read again");
  }

  private append(text: string): void {
    this.word += text;
    this.open = true;
  }

  /** One unquoted character, escape, quoted string or expansion. */
  private wordPart(cwds: Cwds): void {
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
      if (!this.quotedUntil('"', cwds)) {
        this.ignoreDoubleQuotes = true;
        this.word = before;
        this.i = start;
      }
    } else if (c === "$") {
      this.dollar(false, cwds);
    } else if (c === "`") {
      this.backtick(false, cwds);
    } else {
      this.i++;
      this.append(c);
    }
  }

  /** Double-quoted text up to `close`; false when the text ends first. */
  private quotedUntil(close: '"' | "}" | "]" | undefined, cwds: Cwds, singleQuotes = false): boolean {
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
        this.dollar(!singleQuotes, cwds);
      } else if (c === "`") {
        this.backtick(!singleQuotes, cwds);
      } else if (close === "}" && (c === '"' || (c === "'" && singleQuotes))) {
        this.wordPart(cwds);
      } else {
        this.i++;
        this.append(mask(c));
      }
    }
    return close === undefined;
  }

  private dollar(quoted: boolean, cwds: Cwds): void {
    const s = this.s;
    const next = s[this.i + 1];
    if (next === "(") {
      this.i += 2;
      const from = this.heredocs.length;
      this.substitution(cwds, s[this.i] === "(");
      for (const doc of this.heredocs.slice(from)) doc.before = this.word;
      this.append(DYNAMIC);
    } else if (next === "{" && this.ignoreParameters) {
      this.i += 2;
      this.append(DYNAMIC);
    } else if (next === "{") {
      if (++this.depth > MAX_DEPTH) throw tooDeep();
      // `${HOME}`, `${HOME:-x}`, `${HOME:?}` and `${HOME%/}` are all $HOME.
      const known = /^\{(HOME|USER|PWD)(?=\}|:?[-=?]|%%?\/\})/.exec(s.slice(this.i + 1, this.i + 10));
      this.i += 2 + (known?.[1]!.length ?? 0);
      // Inside double quotes, bash still honours single quotes in a pattern (`${v#'"'}`).
      const pattern = /^\{!?(?:\w+|[@*#?$!-])(?:\[[^\]]*\])?[#%/^,]/.test(s.slice(this.i - 1 - (known?.[1]!.length ?? 0), this.i + 256));
      const before = this.word;
      const start = this.i;
      // Read for the commands nested in it. Unterminated: keep reading after it.
      if (!this.quotedUntil("}", cwds, !quoted || pattern)) {
        this.ignoreParameters = true;
        this.i = start;
      }
      this.word = before;
      this.append(known ? this.variable(known[1]!) : DYNAMIC);
      this.depth--;
    } else if (next === "[") {
      this.i += 2; // `$[1 << 2]`
      const before = this.word;
      const start = this.i;
      if (!this.quotedUntil("]", cwds)) this.i = start;
      this.word = before;
      this.append(DYNAMIC);
    } else if (next === "'" && !quoted) {
      this.i += 2;
      this.ansiC();
    } else if (next === '"' && !quoted) {
      this.i++;
    } else {
      const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(s.slice(this.i + 1, this.i + 65))?.[0];
      this.i += 1 + (name?.length ?? 0);
      this.append(name === undefined ? "$" : this.variable(name));
    }
  }

  private variable(name: string): string {
    if (name === "HOME") return mask(this.home);
    if (name === "USER") return mask(basename(this.home));
    if (name === "PWD") return HERE;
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

  private backtick(quoted: boolean, cwds: Cwds): void {
    const s = this.s;
    let end = this.i + 1;
    while (end < s.length && s[end] !== "`") end += s[end] === "\\" ? 2 : 1;
    if (end >= s.length) {
      this.i++; // unterminated: read the rest as ordinary text
      return;
    }
    this.nested(s.slice(this.i + 1, end).replace(quoted ? /\\([`\\$"])/g : /\\([`\\$])/g, "$1"), cwds);
    this.i = end + 1;
    this.append(DYNAMIC);
  }

  /** Read `script` as shell code. Only `eval` code shares this shell's `pushd` stack,
   * loops and functions. */
  private nested(script: string, cwds: Cwds, sameShell = false): Flow {
    const reader = new Reader(script, this.home, this.out, this.budget, this.depth);
    if (!sameShell) {
      const flow = reader.list(cwds);
      this.shells += reader.shells;
      return flow;
    }
    reader.dirs = this.dirs;
    reader.loops = reader.outerLoops = this.loops;
    reader.functions = reader.outerFunctions = this.functions;
    const flow = reader.list(cwds);
    this.shells += reader.shells;
    this.dirs = reader.dirs;
    this.breaks = this.union(this.breaks, reader.breaks);
    this.farBreaks = this.union(this.farBreaks, reader.farBreaks);
    this.returns = this.union(this.returns, reader.returns);
    for (const count of ["all", "unsure", "ofLoop"] as const) {
      this.jumps[count] += reader.jumps[count];
      this.loopJumps[count] += reader.loopJumps[count];
    }
    return flow;
  }

  /** Read `text` (masked) as shell code. Where this shell filled in `$PWD`, that is
   * the folder it is in now, not one the code moves to. */
  private nestedCode(text: string, cwds: Cwds, sameShell = false): Flow {
    if (!text.includes(HERE)) return this.nested(unmask(text), cwds, sameShell);
    this.checkFolders(text.length * (cwds.length - 1));
    this.fillFolders(text, cwds);
    const flows = cwds.map((cwd) => this.nested(unmask(inFolder(text, cwd)), [cwd], sameShell));
    return { ok: this.union(...flows.map((f) => f.ok)), fail: this.union(...flows.map((f) => f.fail)), next: this.union(...flows.map((f) => f.next)) };
  }

  /** Read the shell code passed to `bash -c`, `eval` and the like. Returns the
   * shell's folders after it, which only `eval` can change. */
  private nestedShell(words: ShellWord[], cwds: Cwds): Flow {
    const at = words.findIndex((w) => {
      const name = commandName(w.text);
      return w.redirect === undefined && (name === "eval" || SHELLS.has(name));
    });
    if (at < 0) return stay(cwds);
    if (commandName(words[at]!.text) === "eval") {
      const args = words.slice(at + 1).filter((w) => w.redirect === undefined);
      // `eval` does not read its input, but what only the shell knows may be `bash`.
      if (args.some((w) => w.text.includes(DYNAMIC))) this.shells++;
      for (const arg of args) this.readCopied(arg);
      if (args[0]?.text === "--") args.shift();
      return args.length > 0 ? this.nestedCode(args.map((w) => w.text).join(" "), cwds, true) : stay(cwds);
    }
    for (let i = at; i < words.length; i++) {
      const code = this.dashCWord(words, i);
      if (code !== undefined) this.readCopied(code);
    }
    const code = this.dashCWord(words, at);
    let readsInput = code === undefined || words.slice(0, at).some((w) => feedsInput(w.text));
    for (const word of words) {
      const { text, redirect } = word;
      if (word !== code && !((redirect === undefined || redirect === "<<<") && /[\s<>{;&|$`(]/.test(unmask(text)))) continue;
      const from = this.out.length;
      this.nestedCode(text, cwds);
      if (word === code) readsInput ||= this.out.slice(from).some((c) => mayRunInput(c.words));
    }
    // With `-c`, the input is for the commands in the code. Shells among those were counted there.
    if (readsInput) this.shells++;
    return stay(cwds);
  }

  /** The code of `bash -c CODE`, where `words[at]` is the shell. Undefined when it may take
   * its code from elsewhere: a script, or its input. */
  private dashCWord(words: ShellWord[], at: number): ShellWord | undefined {
    const name = commandName(words[at]!.text);
    if (words[at]!.redirect !== undefined || !DASH_C_SHELLS.has(name)) return undefined;
    let dashC = false;
    let values = 0; // still to come, of options such as `-o pipefail`
    for (const word of words.slice(at + 1, at + 1 + MAX_SHELL_ARGS)) {
      const { text, redirect } = word;
      this.step();
      if (redirect !== undefined) continue;
      if (values > 0) values--;
      else if (/^[-+][A-Za-z]+$/.test(text)) {
        if (name !== "su" && text.includes("s")) return undefined; // `dash -sc x` reads its input too
        dashC ||= /^-.*c/.test(text);
        if (name !== "su") values = text.replace(/[^oO]/g, "").length;
      } else if (dashC && text !== "--") return word;
      else if (!/^--(?:login|norc|noprofile|posix)?$/.test(text) && name !== "su") return undefined;
      else if (!dashC && text === "--") return undefined;
    }
    return undefined;
  }

  /** A shell runs what the substitutions of `word` print. In quotes within that code it is
   * an argument: `bash -c "git commit -m '$(cat <<EOF …)'"`. */
  private readCopied(word: ShellWord): void {
    for (const doc of this.inWord.get(word) ?? []) {
      const before = doc.before ?? "";
      this.budget.steps -= before.length >> 3;
      this.step();
      if (doc.copied && !outsideQuotes(before).open) this.readHeredoc(doc, true);
    }
  }

  /** Pass a heredoc body. */
  private heredocBody(doc: Heredoc): void {
    const key = `${doc.stripTabs}${doc.delimiter}`;
    if (this.unclosed.has(key)) return;
    const s = this.s;
    const start = this.i;
    let at = start;
    let beforeParen: number | undefined;
    // In a substitution, `EOF)` ends the heredoc, also when a later line holds the delimiter
    // alone. So do `EOFx)` and `EOF | sort)`: bash 3.2 ends the substitution at the `)`, and
    // bash 5 the heredoc.
    const endsAtParen = (line: string): boolean => this.budget.ends.atParen && this.substitutions > 0 && line.startsWith(doc.delimiter) && closesParen(line.slice(doc.delimiter.length));
    while (at < s.length) {
      this.step();
      const newline = s.indexOf("\n", at);
      const end = newline < 0 ? s.length : newline;
      const line = doc.stripTabs ? s.slice(at, end).replace(/^\t+/, "") : s.slice(at, end);
      if (line === doc.delimiter) {
        doc.body = s.slice(start, at);
        this.readHeredoc(doc, doc.isCode);
        this.i = Math.min(end + 1, s.length);
        return;
      }
      if (endsAtParen(line)) {
        this.budget.ends.used = true;
        doc.body = s.slice(start, at);
        this.readHeredoc(doc, doc.isCode);
        this.i = end - line.length + doc.delimiter.length;
        return;
      }
      if (beforeParen === undefined && line.startsWith(`${doc.delimiter})`)) beforeParen = at;
      at = end + 1;
    }
    if (beforeParen !== undefined) {
      // `(cat <<EOF … EOF)` with no delimiter line: a syntax error in bash. What follows is still read.
      doc.body = s.slice(start, beforeParen);
      this.readHeredoc(doc, doc.isCode);
      this.i = s.indexOf(")", beforeParen + doc.delimiter.length);
      return;
    }
    // No closing delimiter: keep reading the rest as commands (fail-closed).
    this.unclosed.add(key);
    if (this.unclosed.size > MAX_OPEN_HEREDOCS) throw new TooComplexError("too many unclosed heredocs");
  }

  /** Read a heredoc body, if it was passed already. Fed to a shell it is code; otherwise
   * only the substitutions of an unquoted one run. */
  private readHeredoc(doc: Heredoc, isCode: boolean): void {
    const { body, quoted, cwds } = doc;
    doc.isCode = isCode;
    if (body === undefined) return;
    if (isCode) doc.body = undefined; // read it as code only once
    if (isCode && quoted) this.nested(body, cwds);
    else if (isCode) {
      // The outer shell fills in `$PWD` and removes one level of escapes.
      const filled = body.replace(/\\\n/g, "").replace(/\\([$`\\])|\$(?:PWD\b|\{PWD\})/g, (_all, escaped?: string) => escaped ?? HERE);
      this.nestedCode(filled, cwds);
    }
    else if (!quoted) new Reader(body, this.home, this.out, this.budget, this.depth + 1).quotedUntil(undefined, cwds);
  }

  /** The folders after a `cd`, `pushd` or `popd` that ran and worked. */
  private cwdsAfter(words: ShellWord[], cwds: Cwds): Cwds {
    const at = commandIndex(words);
    const name = words[at]!.text;
    if (name === "popd") {
      const left = this.dirs;
      this.dirs = left?.below;
      return left?.cwds ?? cwds;
    }
    const args = words.slice(at + 1).filter((w) => w.redirect === undefined);
    const target = args.find((w) => !/^-[LPe@-]+$/.test(w.text))?.text;
    if (name === "pushd") {
      const swapped = target === undefined ? this.dirs : undefined; // `pushd` alone swaps
      this.dirs = { cwds, below: swapped === undefined ? this.dirs : swapped.below };
      if (target === undefined) return swapped?.cwds ?? cwds;
    }
    if (target === undefined) return [mask(this.home)];
    if (target === "") return cwds;
    if (target === "-" || /^[+-]\d+$/.test(target) || target.includes(DYNAMIC)) return [undefined];
    return [...new Set(cwds.map((cwd) => absolutePath(inFolder(target, cwd), cwd)))];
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
        if (this.budget.braceChars < 0) throw new TooComplexError("brace expansion too large");
        pending.push(expanded);
      }
    }
    return done;
  }

  /** `~`, `~/…`, `~+` and `~<this user>`, at the start or after `=` or `:`. */
  private expandTilde(word: string): string {
    return word.replace(/(^|[=:])~(\+|[A-Za-z_][\w.-]*)?(?=$|[/:])/g, (_all, before: string, who?: string) => {
      if (who === undefined || who === basename(this.home)) return before + mask(this.home);
      return before + (who === "+" ? HERE : DYNAMIC);
    });
  }
}

/** Each character of `code` outside quotes, and whether it stops inside some. */
function outsideQuotes(code: string): { chars: string; open: boolean } {
  let quote = "";
  let chars = "";
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c === "\\" && quote !== "'") i++;
    else if (quote !== "") quote = c === quote ? "" : quote;
    else if (c === "'" || c === '"') quote = c;
    else chars += c;
  }
  return { chars, open: quote !== "" };
}

/** Does this text have a `)` without its `(`, outside quotes? */
function closesParen(text: string): boolean {
  let depth = 0;
  for (const c of text.includes(")") ? outsideQuotes(text).chars : "") {
    if (c === "(") depth++;
    else if (c === ")" && depth-- === 0) return true;
  }
  return false;
}

/** `xargs` and `parallel` turn their input into arguments. */
const feedsInput = (word: string): boolean => /^(?:xargs|parallel)$/.test(commandName(word));

/** May this command of `-c` code run its input as code, in a way the reader doesn't count? */
function mayRunInput(words: ShellWord[]): boolean {
  const program = words[programIndex(words)]?.text ?? "";
  if (program === "." || program === "source" || words.some((w) => feedsInput(w.text))) return true;
  return program !== "" && !RUNS_NO_ARGUMENT.has(commandName(program)) && words.some((w) => w.redirect === undefined && w.text.includes(DYNAMIC));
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

/** `text` with `$PWD` and `~+` filled in for a command that runs in `cwd`. */
export const inFolder = (text: string, cwd: string | undefined): string => text.replaceAll(HERE, cwd ?? DYNAMIC);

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
