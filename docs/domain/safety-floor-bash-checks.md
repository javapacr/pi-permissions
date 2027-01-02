---
domain: safety-floor-bash-checks
parent: null
type: domain
related:
  - safety-floor-path-checks
  - bash-rule-matching
  - permission-self-edits
last-reviewed: 2027-01-02
---

## Overview

How the always-on safety floor judges a bash command. Path tools are covered in [safety-floor-path-checks](safety-floor-path-checks.md).

Raw text was not enough. The shell rewrites a command before it runs. Quotes, escapes, `.` and `..`, globs, braces, `cd`, relative paths, symlinks and nested shells all let a command name a protected file without containing its name.

So `makeSafetyFloor` runs two passes. Either one can block.

1. **Raw text.** `$HOME` and `$USER` are substituted, then the text is matched: critical `rm -rf` forms, block patterns, protected paths (absolute and `~` form). It also hits inside quotes and comments.
2. **Shell words** (`checkShellWords`), for the `bash` tool only. PowerShell commands share the `bash` family but not its syntax. `readShell` splits the original command into simple commands and removes quoting as bash does. The same three checks run on the words.

```mermaid
flowchart TD
    A[bash command] --> B{raw text matches?}
    B -->|yes| X[block]
    B -->|no| C[readShell]
    C -->|too complex| X
    C --> D{recursive rm of a critical path, or block pattern in a command?}
    D -->|yes| X
    D -->|no| E{word is an alias path, too deep, or protected?}
    E -->|yes| X
    E -->|no| F[rules and mode]
```

The user-facing lists of what is and is not covered are in [README: How the floor reads a bash command](../../README.md#how-the-floor-reads-a-bash-command).

## Decisions & Constraints

### What the reader resolves

- `readShell` returns each simple command with its words and every folder it may run in (`cwds`).
- It handles quoting, `$'…'`, redirects, heredocs, braces, `~`, subshells, substitutions, and code given to a shell or `eval`.
- It follows `cd`, `pushd` and `popd`. It parses lists, pipes, groups, `if`, loops, `case` and functions, and works out where the shell may be after each (`Flow`: after success, after failure, and for the next command). Pipes, subshells and `&` do not move the shell. `exit`, `return`, `break` and `continue` stop a flow only when they are certain to run (`jump`): the plain command with a number at most, no redirect, not redefined in the command (`redefines`; the text is read again when one is found), and nothing that `distrustsJumps` finds in the raw text. `enable` is looked for in the words instead, so `--enable-shared` is harmless. All others count as both run and not run. Any redirect on a compound command may fail and skip it (`ifSkipped`); nobody tries to work out which ones can. `break` and `continue` count only inside a loop of the same subshell or function: elsewhere bash 5 ignores them and bash 3.2 stops, so the reader goes on. A plain `cd`, `mkdir` or `git clone` is assumed to work unless `||`, `if` or `!` asks.

### Heredocs

- A heredoc is shell code only if it feeds a shell: through its own command, a later part of its pipeline, a group it is given to or is in, or `>(…)`. An `eval`, `bash x.sh` or `trap` elsewhere on the line does not count. pi-mise puts an `eval` before every command, so a per-line rule blocked ordinary file writes.
- The shell may come after the body (`{ cat <<E … E } | bash`), so the body is kept and read again as code when one is found (`readAsCode`).
- `bash -c "$(cat <<E …)"` and `eval "$(cat <<E …)"`: the body is code (`readCopied`), but only for the `-c` or `eval` words and only when a command in `COPIERS` gets the heredoc and the `$(…)` is not in quotes inside the code. `bash notify.sh "$(cat <<E …)"` is a message, and `eval "$(python3 - <<E …)"` is Python.
- `sh -c 'cat > f' <<E`: the input belongs to the commands in the code, so the shell itself does not count (`dashCWord`). Shells in the code do. So does code that may run its input in another way (`mayRunInput`): `.`, `source`, `xargs`, or an unknown value, unless the command is in `RUNS_NO_ARGUMENT`. Options that are not known for certain also leave the shell counted: `bash -s x -c y` and `dash -sc y` read their input.
- Where a heredoc ends depends on where it is. Inside `$(…)`, `<(…)` and `>(…)`, the delimiter, optional blanks and a `)` end it, even if a later line holds the delimiter alone. So `EOF)"` ends it, and the next heredoc's `EOF` does not. Reading on hid every command in between. In a plain `( … )`, bash reads on.
- Bash 3.2 and 5 don't always agree on that end: 3.2 also counts the parentheses in the lines before, 5 takes any `)` on a line that starts with the delimiter. Two wider rules, which also ended at `EOF | tr a b)`, each opened a bypass. Ending too early is as bad as too late, because an apostrophe in the rest of the text then opens a string. So when a heredoc ended this way, `readShell` reads the command a second time without the rule, and both readings count.
- When it is unclear, the body counts as code: `eval` with unknown text, `exec` without a command, a function that runs a shell, and a heredoc whose body does not come before the `)` of its substitution (bash 3.2 runs those lines as commands).

### What it does not evaluate

- It runs nothing. The only variables it knows are `HOME`, `USER` and `PWD`. `USER` is taken to be the last segment of the home folder.
- Any other expansion, and any substitution, becomes `DYNAMIC`, a marker for "only the shell knows". A substitution's own commands are still read.
- A word that starts with `DYNAMIC` names no path. An `rm` argument that does may be `-r`, so it counts as recursive.

### Masking

- A quoted `~ * ? [ ] { } ,` is not special. The reader swaps it for a Unicode noncharacter (`mask`), so brace, tilde and glob logic skip it.
- `unmask` restores the text before it is compared or looked up. A word or folder that is still masked is not a real path. `$PWD` and `~+` stay a marker until `inFolder` fills in each possible folder.

### Bounds and fail-closed

- The command is agent input, so work is bounded: nesting depth (`MAX_DEPTH`), reader steps per input character, brace-expansion output, distinct unclosed heredocs, and word checks in folders beyond the first (`MAX_FOLDER_CHECKS`). There is no cap on the number of folders: it doubles with every `cd` whose success is unknown, and ordinary monorepo loops do that.
- Past any of these the reader throws `TooComplexError` and the floor **blocks**, unless all its lists are empty. The error message is the cause shown to the user.
- Other limits do not block by themselves. A glob segment too long or a character class is assumed to match. A non-glob path over 4096 characters is dropped, because the kernel rejects it.
- Broken syntax is not skipped. After an unterminated quote or heredoc, the rest is still read and checked.

### Only safe to restrict

`readShell` is an approximation. It assumes `cd` worked, hides values behind `DYNAMIC`, and does not see code in scripts or in other programs' arguments. Use it for deny or ask decisions only. **Never use it to widen an allow.** The floor uses it, and so do ask and deny bash rules ([bash-rule-matching](bash-rule-matching.md)) and the self-edit check ([permission-self-edits](permission-self-edits.md), which also uses `wordRoles`). Allow rules do not.

### When a word is text (`wordRoles`)

A floor block cannot be overridden by rules or mode. A false block leaves the user stuck, so a word that only names a path must pass: `--exclude=.ssh`, `grep .profile f`, a commit message.

| Role | Words | Effect |
|---|---|---|
| `text` | here-strings, a command word without `/`, `echo`/`printf` words, search patterns and programs, skip names (`fd -E`, `eza -I`, `tree -I` and `zip -x` too), strings compared in `[`, `[[` and `test`, the regex after `=~`, `find -name` values, `git`/`gh` messages, `ssh` operands | a relative path does not count |
| `listed` | words of `ls`, `eza`, `du`, `stat` | a glob does not count |
| `remote` | words of `scp`, `rsync`, `sftp` | what follows `:` is not split off |
| `path` | everything else, and file redirect targets | all checks |

- A word is `text` only where the command is known not to open it. When unsure, it is `path`.
- `programIndex` finds the command behind `rtk`, `rtk proxy` and `mise exec --`, which run the rest unchanged. Only exact forms count: an option in between could take the next word as its value. `env`, `sudo` and the like are not skipped.
- `text` is not a free pass. A word that contains a protected absolute path blocks in any role. An absolute word is still resolved.

### How words are resolved

- `protectedWord` tries the whole word and the parts a program may read as a path (`--file=P`, `-iP`, `@P`, `P:/mnt`). Web addresses are not split.
- `candidates` returns every place a part may reach:
  - `absolutePath`: against each folder the command may run in, with `..` cut as text.
  - `realGlob`: the folders before the first glob, resolved.
  - `kernelPath`: `..` applied to the real folder before it, so `link/..` is the parent of the link's target.
  - `.*` also read as `..`, as macOS bash 3.2 does.
- `wordRealpath` is `realpathLenient` for many paths: it walks down from the root, memoizes, and stops at the first missing folder.
- **Automount exception:** on macOS, paths under `/home`, `/net` and `/Network` are compared as written. Each lookup there is slow, and any word may name one.
- A protected or critical entry is matched as written, by realpath and through `/System/Volumes/Data` (`floorEntry`), case-folded where the filesystem folds case.
- **macOS alias words** (`/.vol` and the like) are blocked unless the word is `text`, also when written as a glob or reached through a link.
- **Links past the path limit:** if any lookup for a word passes the kernel's limit, the command is blocked. Entries use a separate resolver, so a deep protected entry does not trigger this.

### `rm` rules (`recursiveRmTargets`, `criticalTarget`)

- Any word named `rm` starts the check, so wrappers (`sudo`, `env`, `xargs`) do not hide it. It is skipped for `grep`, `rg`, `echo`, `printf` and for `git` (unless `foreach` or `run` comes first).
- These skips apply to the second pass only. The raw pass still blocks `rm -rf /etc` inside `git rm -rf /etc` or `echo rm -rf /etc`.
- `-f` is not required: without a terminal `rm -r` does not prompt.
- Blocked targets: a critical path, a parent of one (`~/..`), or a glob that matches either.
- Emptying a critical folder (`/etc/*`, `~/*/*`) blocks too. `/tmp/*` is the exception.
- `rm link` removes the link, so its target is not followed. `rm link/` follows it.

## How to Extend / Modify

- **New shell syntax:** teach `Reader` to consume it. Check it against real bash: generate harmless commands that print `$PWD`, run them, and compare with `cwds`. Hand-picked cases missed a bypass in three review rounds; the comparison found them at once. A reader that falls out of step with bash hides the rest of the command.
- **New command that takes code:** add it to `SHELLS`. Ask and deny rules also treat it as a wrapper, try every later word as a command start, and match any such command with more than 64 later words. Update the wrapper list in the README's "Match limits" too.
- **Any reader change** also changes which commands ask and deny rules match, when `TooComplexError` makes every such rule match, and which commands the self-edit check asks about.
- **False block:** give the word a role in `wordRoles`, only if the command cannot open it. Add both the pass case and the nearest case that must still block.
- **New expansion:** resolve it only if the value is certain without running anything. Else leave `DYNAMIC`.
- **Less reading:** a word role or a flow that ends (`stay([])`) can open a bypass. Ask when the shell or the tool does something else: a failed redirect skips `return`, so only an allowlisted form may end a flow. Two attempts to list the redirects that cannot fail were both bypassed. And an option before the skip option may take it as a value.
- **Loops over input:** charge them to the budget (`step`, or `checkFolders` for work per folder), or a crafted command can stall the floor. Charge what it costs: a glob, a `$PWD`, an `rm` target or a folder path of thousands of characters is many times dearer than a plain word.
- **Changed coverage:** update the README lists.
- **Tests:** `tests/fix-18-bash-floor.test.ts` has blocked cases, passing cases, documented limits and bounds. `tests/fix-33-bash-alias-paths.test.ts` covers alias and deep-link words.

## Related Domains

- [safety-floor-path-checks](safety-floor-path-checks.md): the path-tool side; shares the alias, link and case-fold helpers
- [bash-rule-matching](bash-rule-matching.md): how ask and deny rules use the same reader
- [permission-self-edits](permission-self-edits.md): prompts for commands that name permission or agent files
- [README: How the floor reads a bash command](../../README.md#how-the-floor-reads-a-bash-command): covered and uncovered forms
- [backlog item11](../backlog/item11.md): parked matcher gaps

## Source Files

- `shell-words.ts` — the shell reader, masking, bounds, glob matching
- `safety.ts` — both passes, `wordRoles`, word resolution, `rm` checks

## Evolution

### Read bash commands as shell words (2027-01-01)

**Why** — Matching raw text let quoting, relative paths, globs and nested shells reach protected files.

**Invariants**

- The second pass only adds blocks; the raw-text pass still runs.
- A command past the reader's bounds is blocked.
- The reader runs nothing.

**Decisions**

- Words that only name a path pass, because a floor block cannot be overridden.
