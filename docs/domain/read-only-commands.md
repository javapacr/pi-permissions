---
domain: read-only-commands
parent: null
type: domain
related:
  - bash-rule-matching
  - safety-floor-path-checks
last-reviewed: 2027-01-02
---

## Overview

How a `bash` command from the read-only list (`ls`, `cat`, `git status`, …) runs without a prompt in `default` and `acceptEdits` mode and in background subagents (#39). The list, the flags and the limits are in the README under "Read-only commands". This page says why the checks are the way they are.

The agent is not trusted: it may follow injected instructions, can write most files in `acceptEdits`, and may work in a repository someone else prepared. A command that runs free must not write, start another program, or read a protected file. In any doubt it prompts.

```mermaid
flowchart TD
    A[bash call, floor passed] --> B[deny and ask rules, whole command and each part]
    B -->|deny| X[block]
    B -->|ask| P[prompt]
    B -->|allow or bypass mode| F[run]
    B -->|no rule| C{parser: only listed commands and flags?}
    C -->|no| P
    C -->|yes| D{program and paths safe?}
    D -->|no| P
    D -->|yes| E{git part?}
    E -->|no| F
    E -->|yes| G{siblings, environment, config, git folder, hook, submodules safe?}
    G -->|no| P
    G -->|yes| F
```

In a subagent, which cannot prompt, "prompt" means the call is blocked.

## Decisions & Constraints

### Its own parser

`readonly-parse.ts` accepts only text that bash cannot turn into something else. Don't replace it with `shell-words.ts`: that reader is made for deny and ask, where reading too much is safe. Here it would let commands run.

- A word is plain or quoted as a whole. A mixed word such as `--include='*.ts'` prompts. Letting it run is an open option on #39 and needs the user's decision.
- Every word that starts with `-` is checked as a flag, wherever it stands. `find . -name -- -delete` deletes, because `-name` takes the `--`.
- Flags match exactly. git accepts abbreviations such as `--outp=f`.
- The command is judged as bash gets it: JavaScript's `trim()` also removes characters that bash keeps in a file name.

### Words are paths

Every word is checked as a path, flags included, because BSD tools stop reading flags at the first operand. Relative words are resolved against the cwd and its realpath, since `..` differs between the two. The paths are not normalised as pi's tools do: bash keeps a leading `@`.

A `Read` rule may itself name a file through a link (`Read(//etc/hosts)` on macOS), so the rules are also resolved (`resolveCompiledPath`). That works for the folders before the first glob only. Names are also compared with `foldName`, since macOS opens `.env` as `.ENV`.

### Work is bounded

The command is agent input, and each path costs several lookups (about 4 ms). `isTooLongToCheck` counts before the first lookup, and past the limit the command prompts. The rules and the floor don't depend on that limit. Avoid regexes that are quadratic on long input.

### Programs

A listed program must be one the agent cannot replace, so its file may not be writable by the user's account: `acceptEdits` allows writes outside the work folder, and overwriting keeps the execute bit. Apple's `/usr/bin/git` is a stub that starts the git named in `xcrun_db`, a cache in the user's temp folder (`xcrun_verbose=1 /usr/bin/git --version` shows the lookup). It never runs free. A link to a program of another name (a mise shim) is the same kind of stub: it starts what its own config says.

Commands that go through folders are never free while a `Read` deny or ask rule exists: what they will meet is not known beforehand.

### git reads more than the command says

Each of these ran a program or printed a protected file before its check existed:

| What | Check |
| --- | --- |
| Config keys that name a program | allowlist for the repository's config, list of risky keys for every other scope |
| `GIT_*` variables | allowlist |
| `post-index-change` hook, submodules | the command prompts when there is one |
| A folder with its own `.git` in place of an indexed file: git reads that `.git` | no indexed path may be a folder |
| `mailmap.file`: git log prints the names in it | risky key for every scope outside the repository |
| A section with an empty name, `[filter ""]` | the patterns accept empty names |
| A command before git that waits (`tail -f x \| head -1; git status`) while the config changes | only `echo` and `pwd` may come before git. Not git itself: `git log --grep` with a slow pattern, or `git status` where a `.gitignore` is a pipe, waits too |
| `trace2.*`: any git, also a probe, appends the config's text to a file the config names | probes run with the trace variables set to `0`, and the key is risky |
| A link in `.git`, such as `packed-refs` → a secret: git prints its lines in an error | only plain files and folders in the git folder, except below `hooks` |
| `core.attributesFile` naming a secret: git quotes its lines in a warning | risky key for every scope outside the repository |
| `objects/info/alternates`, `commondir`, a `gitdir:` file: `git log` prints another repository's history | the git folder must be the repository's own and borrow no objects |
| Another call in the same message that writes the config first | git runs free only beside calls that read |

`git diff`, `git show` and the forms of `git log` that print file content are not on the list. Objects have no path, so a protected file in the history cannot always be recognised: its worktree may be removed, or it was committed under another name. Running them free is #56 and needs the user's decision. A new `git log` flag must not turn on a patch.

The order of the probes in `inspectRepository` matters: nothing the repository supplies may run during a probe. Probes obey the user's config, which the agent may have written. The command is never rewritten to make it safe: that cannot switch off filter drivers and breaks commands wrapped by the sandbox.

### Rules still win

`withPartRules` adds the deny and ask rules of each part, as written and without quotes, in every mode. It compares plain text (`plainCommandMatcher`): reading the part without its quotes as shell again would turn `grep 'a|curl x'` into a `curl` command. `rules/bash.ts` also finds rules inside chains. Both stay: this check does not depend on how that one reads a chain.

Commands behind `rtk` or `mise exec --` are not on the list, although ask and deny rules look behind them.

## How to Extend / Modify

- **New flag or command:** read its manual for macOS and GNU first. Ask whether it can write, print file content from git's history, run a program, follow links, read names from a file, or take the next word as its value. Add it to `readonly-parse.ts`, to `isRecursive` if it goes through folders, to the README table and to the tests. It loosens the rules, so the user decides.
- **New git version:** look for new config keys, hooks and variables that start a program. Add a test with a marker program that really fires.
- **New check:** any exception must end in a prompt.

## Related Domains

- [bash-rule-matching](bash-rule-matching.md): how ask and deny rules find a command in a chain.
- [safety-floor-path-checks](safety-floor-path-checks.md): the floor check used for each path.

## Source Files

- `readonly.ts`: paths, programs, part rules, `runsReadOnly`.
- `readonly-parse.ts`: parser and flag lists.
- `readonly-git.ts`: siblings, environment, config and probes.
- `readonly-gitdir.ts`: the git folder.
- `index.ts`: `settle` and the `tool_call` handler.
- `tests/w2-readonly.test.ts`

## Evolution

### Read-only commands run free (2027-01-02)

Issue #39, epic #37. Before this, every bash command without an allow rule prompted in `default` and `acceptEdits` mode.
