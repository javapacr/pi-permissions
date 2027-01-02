---
domain: permission-self-edits
parent: null
type: domain
related:
  - project-files-only-tighten
  - safety-floor-bash-checks
last-reviewed: 2027-01-02
---

## Overview

An agent has to ask the user before it changes its own permissions, in every mode. `selfEditReason` in `self-edit.ts` says why a call may do that, or returns nothing.

It looks at `edit` and `write`, and at bash and PowerShell commands. Other tools are not checked.

The order of a call is: safety floor, deny rules, **self-edit**, ask rules, allow rules, mode. So the floor and deny rules still block, and no allow rule skips the prompt. `evaluate` returns an `ask` with `source: "self-edit"`. An allow rule passes a call that no deny or ask rule matched. The mode decides only when no rule matched.

```mermaid
flowchart TD
    A[edit, write, bash, PowerShell] --> B{floor or deny?}
    B -->|yes| X[block]
    B -->|no| C{selfEditReason?}
    C -->|no| D[ask rules, allow rules, mode]
    C -->|yes| E{can someone be asked?}
    E -->|no: child or no UI| X
    E -->|yes| F[Allow now / Deny]
```

## Decisions & Constraints

### Edit and write

Every path pi may open is checked (`pathCandidates`), as written and by realpath. The call asks when it:

1. writes a permission file: `permissions.json` or `permissions.local.json` under a `.pi` folder, or one of the session's three scope files by any spelling;
2. writes a `.git`, `.pi` or `.agents` inside an agent folder, or a file in one. pi-subagents then skips the agents beside it, so another agent of the same name could run;
3. edits an agent file so that some mode changes.

### Agent files: compare the modes, not the text

- A file counts if it is a `.md` in an agent folder, or the target of a link in one.
- The edit is applied in memory. `edit` must match each `oldText` exactly once. If it does not, the call asks, because pi also matches loosely and that is not repeated here.
- An existing file whose frontmatter stays the same is free. No lookup reads more of it.
- Otherwise the modes are looked up before and after, with the spawn code (`resolveChildMode`, `lookUpMode`, `earlierPin`, `lookUpPin`). The lookups read through `files` (`AgentFiles`): `withEdit` shows the edited file and the folders it would make. A new file is tried at the start and at the end of its folder listing.
- Every name the file answers to is tried, before and after the edit. So are each session mode, the parent's and the child's view, and the session folder plus the folders whose sessions find the file.
- Each is also tried without `children` entries and handed-down modes. An entry can hide a change here and not in another project, or after it is removed.
- A change in either direction asks.

**Why** — A list of "dangerous" fields would miss shadowing by name, alias or package. Running the real lookup needs no second set of rules.

### Marker files

Rule 2 above uses the same markers (`NESTED_MARKERS`) that make the lookups skip a folder. Keep them one list.

### Bash and PowerShell

- The command is read with the floor's shell reader. PowerShell text is read that way too, and also as plain words of one command.
- A word, or a part of it, that names a permission file, an agent file or an agent folder asks. What the command does with it is not known, so reading asks too. The read tools stay free, and the reason points to them.
- Search patterns and messages are left out, by the floor's word roles (`wordRoles`).
- **Two words.** The file name and the folder may be apart: `cp x/permissions.json .pi`. A file name at the end of one word is joined to a folder that another word names, when that folder is a `.pi` or the agent dir, or the command copies or moves files. A download into a folder with an unknown value counts too. A copy or move of any file (`"$SRC"`) into a `.pi` or the agent dir counts.
- **Unknown folders.** A value only the shell knows can stand for the folders above a name, so `"$DIR/permissions.json"` asks.
- **Globs** are matched against the guarded names. In an unknown folder, a glob that spells no part of a name (`"$DIR"/*.json`) does not count, unless `.pi` or `.agents` is written after the unknown value. Such a glob counts right inside a `.pi` folder; deeper down only where a permission file exists, so `.pi/docs/*` is free.

**Why** — Words and names are what can be known without running anything. It is an approximation that only adds prompts.

### One prompt for one call

The prompt offers `Allow now` and `Deny`. Nothing is cached or saved (`askOnce` in `ask.ts`). A subagent, or a session without a UI, is denied with `onceReason`, which tells the agent to bring it to the user.

**Why** — A saved approval would let later changes pass unseen. A floor block was rejected because the user could not approve a change. Asking only in `acceptEdits` was rejected because bypass is the default mode.

### Fail closed

- Any error in the check asks. This covers a command too complex to read.
- An agent folder with more than 1,000 folders (`MAX_FOLDERS`) is such an error. Then every command, edit and write that gets this far asks.
- A file with more than 100 names (`MAX_NAMES`) asks when its frontmatter changes.

### Limits

The check does not see everything, for example what a script writes. The full list is in [README: Permission files are protected](../../README.md#permission-files-are-protected). It is the only list; do not copy it here.

## How to Extend / Modify

- **New lookup path for modes:** add it to `modesOf` in `self-edit.ts`, and read files through `files`. A lookup that reads the disk directly sees no edit, so the change would pass.
- **New frontmatter or settings field that decides a mode:** the unchanged-frontmatter shortcut covers frontmatter only.
- **New permission file or agent folder:** add it to `guardedPaths`.
- **New command that copies, moves or downloads:** add it to `PLACES` or `DOWNLOADS`.
- **Shell reader or `wordRoles` change:** it changes this check too.
- **Changed coverage:** update the README section.
- **Tests:** `tests/w3-self-edit.test.ts`. Add the call that must stay free along with the one that must ask.

## Related Domains

- [project-files-only-tighten](project-files-only-tighten.md): the lookups this check runs
- [safety-floor-bash-checks](safety-floor-bash-checks.md): the shell reader and word roles
- [README: Permission files are protected](../../README.md#permission-files-are-protected): behaviour and limits for users

## Source Files

- `self-edit.ts` — the check
- `evaluator.ts` — where it sits in the order
- `ask.ts` — the once-only prompt and `onceReason`
- `index.ts` — passes the lookup input; denies in a child
- `child.ts` — `AgentFiles` and the mode lookups

## Evolution

### Ask before an agent changes its own permissions (2027-01-02)

**Why** — An agent could edit its permission files or agent files and loosen its own rules without a prompt.

**Invariants**

- Floor and deny blocks come first; no allow rule or earlier approval skips the prompt.
- A check that fails asks.
- The dialog's save options and hand edits stay free of prompts.
