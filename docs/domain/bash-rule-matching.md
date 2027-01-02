---
domain: bash-rule-matching
parent: null
type: domain
related:
  - safety-floor-bash-checks
  - read-only-commands
last-reviewed: 2027-01-02
---

## Overview

How a `Bash(…)` or `PowerShell(…)` rule is matched against a command. The main question is how ask and deny rules find a command inside a chain (`cd x && rm -rf y`) or behind a wrapper (`env rm -rf y`).

`evaluator.ts` calls `matchBashRule` once per rule. It sets `normalize` for deny and ask rules, never for allow rules. The safety floor is a separate check: see [safety-floor-bash-checks](safety-floor-bash-checks.md).

```mermaid
flowchart TD
    A[matchBashRule] --> B{allow rule?}
    B -->|yes| C[regex on the trimmed raw command]
    B -->|no| D{raw command matches?}
    D -->|yes| M[match]
    D -->|no| E{normalised form matches, or too complex?}
    E -->|yes| M
    E -->|no| F{word form matches, or too complex?}
    F -->|yes| M
    F -->|no| N[no match]
```

## Decisions & Constraints

### Forms are only added

Ask and deny rules are tried in this order:

1. The raw command, trimmed.
2. Normalised forms (`normalise`, #10): joined `\` lines, each line on its own, collapsed blanks, leading `sudo` and `VAR=val` peeled.
3. Word forms (`wordForms`): every command inside a chain or a wrapper, as the shell would see its words.

Each step only adds text to try. A later step can never undo an earlier match, so ask and deny rules can only gain matches. Keep it that way: never replace a form with a "better" one.

For steps 2 and 3, whitespace runs in the rule collapse to one space, as they do in the forms.

### Allow rules are left alone

- An allow rule sees only the trimmed raw command, through `bashGlobToRegex`.
- Any extra form would widen an allow. That is fail-open.
- The constraint was that allow rules match no more than before, so this path was not changed.
- The regex backtracks. An allow rule with several `*` can still be slow. This is known and open ([#49](https://github.com/javapacr/pi-permissions/issues/49)).

### Word forms

`wordForms` uses the safety floor's shell reader (`readShell`), which removes quoting and finds the commands in chains, substitutions, `bash -c` strings and heredocs fed to a shell. The reader is an approximation that is safe only for restricting. That is why ask and deny rules use it and allow rules do not.

- **Two homes.** The command is read twice: with `~` as the home folder, so a rule written with `~` matches, and with the real home, so an absolute rule matches.
- **Command word.** `commandIndex` skips redirects, assignments and words such as `then` or `time`. Redirects are dropped from the form.
- **`time`.** The reader drops `time` and its options itself, so after a pipe `time -o f rm -rf y` is read as a command named `f`. This is a known miss.
- **Worklist** (`addStarts`). One command line may start several commands. Each start yields forms and may add more starts:
  - past `sudo` and `VAR=val` prefixes (`peeledStarts`, which takes words that are already split, so quoted and empty arguments survive);
  - after each `-exec`, `-execdir`, `-ok` and `-okdir` of `find`;
  - behind `rtk` and `mise exec … --` (`prefixedStarts`), see below;
  - at every later word after a wrapper (`WRAPPERS`). Nobody parses each wrapper's options. Trying every word costs false positives but does not miss the command behind an unknown option.
- After `time`, `command` or `builtin`, which `commandIndex` has already skipped, every word is a start too. Not after `command -v` or `command -V` (`isLookup`): they run nothing, so the command adds no forms. Code in its arguments is still read, because `readShell` lists that as commands of its own. A command that redefines `command` as a function or alias can hide one this way, as it can with any other name ([#49](https://github.com/javapacr/pi-permissions/issues/49)).
- **A looked-up name that is then run.** `$(command -v curl) URL` and `c=$(command -v curl) && $c URL` run `curl`, but a `curl *` rule does not catch them. Counting lookups inside `$(…)` would make ordinary checks such as `[ -x "$(command -v curl)" ]` prompt. This is a known miss and open in [#49](https://github.com/javapacr/pi-permissions/issues/49).
- **`rtk` and `mise exec`.** RTK's pi extension puts `rtk` before ordinary commands, and it normally runs before this one ([#51](https://github.com/javapacr/pi-permissions/issues/51)). So they are not in `WRAPPERS`: trying every later word would make `rtk grep curl src` match `curl *`. Their options are parsed instead, to find the one command start, or two for an `rtk` subcommand that runs a command (`RTK_RUNNERS`). The floor's `programIndex` is stricter: it may not skip a word it is unsure of, while a wrong start here only adds a form.
- **Without `rtk`** (`withoutRtk`). Steps 2 and 3 also read the command with its `rtk ` and `rtk proxy ` words cut from the text. That is close to what the model wrote, so rules with a pipe, quotes or the words before `rtk` match (`curl * | sh`, `uv run pytest *`). It does not undo RTK's renames (`cat f` → `rtk read f`): those are a known miss, and [#53](https://github.com/javapacr/pi-permissions/issues/53) proposes a fix.
- **Head.** The command word is tried as written, as its file name, and as its file name in lowercase (`/bin/rm`, `RM`). The written one stays, so rules with a path or capitals still match.
- **`rm` flags.** An extra form puts the recursive and force flags in front as one `-rf`, `-r` or `-f`. So one rule written with `-rf` covers the other spellings. Only the head of a form gets this and the file name, so `Bash(sudo rm -rf *)` misses `sudo rm -fr y`; `Bash(rm -rf *)` catches it.
- **Quoted script exception.** The last word after a wrapper may be a script (`bash -c 'cd ~/repos/curl && make'`). It holds a space before its first `/`, so it is not a path. It keeps only its own text, or `curl *` would match it.

Forms are built from unquoted words, so a rule that spells quotes does not match them. In a command made only of read-only commands, `withPartRules` also matches each part as written and without quotes, as plain text: see [read-only-commands](read-only-commands.md).

PowerShell rules use the same path, with the command read as bash. That adds matches, but reads other quoting wrongly: a backtick escape can make quoted text match, and commands in most script blocks or behind a backslash path are missed. The safety floor does not use the reader for PowerShell.

### Bounds fail closed

The command is agent input, so the work is bounded. Past a bound, **every** ask and deny rule matches. Cutting the work short would let a long command slip past a deny rule.

| Bound | Limits |
|---|---|
| `MAX_STARTS_PER_LINE` | `sudo` and `VAR=val` command starts in one line, and the later words tried after a prefix whose value holds a substitution (`FOO=$(date) npx eslint` with 70 files) |
| `MAX_LATER_WORDS` | words after a wrapper, `-exec`s in one `find`, and starts behind stacked `rtk` and `mise exec --` |
| `MAX_FORM_CHARS` | total length of all word forms, repeats included; counted again for the text without `rtk` |
| `TooComplexError` | the shell reader's own bounds, such as nesting depth |

The cost of this choice: a harmless command that is long or deeply nested prompts or is blocked, and the reason names the first ask or deny rule. One unrelated deny rule is enough to refuse it with no prompt.

### Linear glob matcher

Ask and deny rules do not use the regex. One wrapped command can have many long forms, and a regex with several `.*` took seconds over them.

`linearGlobMatcher` splits the glob at `*` and finds each literal in order. Taking the earliest place for each literal is enough: it leaves the most room for the ones after it, so no backtracking is ever needed.

It must agree exactly with the regex. A difference is either a lost deny match or a new false positive:

- Text with a line break (`\n`, `\r`, U+2028, U+2029) does not match.
- A trailing ` *` or `:*` means: the prefix alone, or the prefix followed by a space or a tab.
- Case folding (`foldCase`) works as the regex `i` flag does: one UTF-16 unit at a time, and never from non-ASCII to ASCII.

A rule that itself holds a line break uses the regex on the raw command.

### Memos

`evaluate` asks once per rule about the same command, so the normalised forms and the word forms are each kept for the last command (one entry each). `foldedOnce` keeps the case-folded forms too: folding a long command once per rule was itself a slowdown. `foldedCommand` does the same for the raw command.

### Coverage

What is and is not caught is listed in the "Match limits" part of [README: Bundled defaults](../../README.md#bundled-defaults). The limits there and in [#49](https://github.com/javapacr/pi-permissions/issues/49) are open. The user has not accepted them.

## How to Extend / Modify

- **New wrapper:** add it to `WRAPPERS` in `rules/bash-words.ts`. A shell goes in `SHELLS` in `shell-words.ts` instead, which also changes what the safety floor reads as code. A word that `commandIndex` already skips also goes in `SKIPPED_WRAPPERS`.
- **New prefix like `rtk`,** put before commands by a tool: parse it in `prefixedStarts`, not `WRAPPERS`.
- **New flag spelling:** for `rm`, extend `mergeRmFlags`. For a `sudo` option that takes a value, extend the `SUDO_*` sets in `rules/bash.ts`. Add a form next to the original; do not rewrite it.
- **`sudo` walk** (`sudoCommandIndices`): it does not visit words in order. `fallbackFrom` must stay the earliest word with unsure bounds, or the words before it are never tried.
- **Changing the matcher:** compare the old and new matcher on many random inputs, in both directions, with and without case folding. Then compare with `main`: no ask or deny match may be lost, and no allow match may be gained. The random test in `tests/w1-chains.test.ts` checks only one direction (what the raw regex matches, the ask path matches).
- **New work per command:** put a bound on it that fails closed, and cache what does not depend on the rule.
- **Changed coverage:** update the README lists.
- **Tests:** `tests/w1-chains.test.ts` (chains, wrappers, bounds, speed, allow unchanged) and `tests/fix-10-bash-whitespace.test.ts` (normalised forms, documented limits). Add the ordinary command that must stay unmatched along with the one that must match.

## Related Domains

- [safety-floor-bash-checks](safety-floor-bash-checks.md): the floor, which owns the shell reader
- [read-only-commands](read-only-commands.md): `withPartRules`, the check of each part of a read-only command
- [README: Bundled defaults](../../README.md#bundled-defaults): match limits for users

## Source Files

- `rules/bash.ts` — `matchBashRule`, normalised forms, `peeledStarts`, glob regex and linear matcher
- `rules/bash-words.ts` — word forms, wrappers, `rtk` and `mise exec`, bounds
- `shell-words.ts` — `readShell`, `commandIndex`, `SHELLS`, `TooComplexError`

## Evolution

### Rules match behind `rtk` and `mise exec` (2027-01-02)

**Why** — With RTK's pi extension installed in its normal place, pi-permissions sees `rtk git status`, so every ask and deny rule for a command that RTK knows missed it ([#51](https://github.com/javapacr/pi-permissions/issues/51)).

**Decisions**

- One or two exact starts instead of every later word, because RTK prefixes ordinary commands all the time.
- Renamed commands stay a known miss here. A table of RTK's names would have to follow its releases. pi still holds the command as the model wrote it, so [#53](https://github.com/javapacr/pi-permissions/issues/53) proposes checking ask and deny rules against that text too.

### Ask and deny rules match inside chains and wrappers (2027-01-02)

**Why** — A rule such as `Bash(rm -rf *)` was bypassed by a chain, a wrapper, a path, quoting or another flag order.

**Invariants**

- Ask and deny matches are only gained, compared with the raw command and the normalised forms.
- Allow rules see only the raw command.
- A command past a bound matches every ask and deny rule.
- The linear matcher agrees with the regex.

**Decisions**

- Every later word after a wrapper is tried, and the false positives are the price. They are open in [#49](https://github.com/javapacr/pi-permissions/issues/49).
