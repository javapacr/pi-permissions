---
domain: safety-floor-path-checks
parent: null
type: domain
related:
  - safety-floor-bash-checks
last-reviewed: 2027-01-02
---

## Overview

How the always-on safety floor decides whether a path tool (`read`, `edit`, `write`, `grep`, `find`, `ls`) may touch a path. The floor must judge the file pi really opens, not the text of the call.

- `canonicalize` gives each call one `path` (pi 0.87.1 resolution, used by deny/ask/allow rules) and a list of `pathCandidates` (used by the floor only).
- `makeSafetyFloor` checks every candidate. One bad candidate blocks the call.

```mermaid
flowchart TD
    A[path tool call] --> B[candidates: every path pi may open]
    B --> C{edit or write of the bundled defaults?}
    C -->|yes| X[block]
    C -->|no| D{leads past the path limit?}
    D -->|yes| X
    D -->|no| E[realpathLenient]
    E --> F{macOS alias path?}
    F -->|yes| X
    F -->|no| G{on or under a protected path?}
    G -->|yes| X
    G -->|no| H{grep or find above an existing protected path?}
    H -->|yes| X
    H -->|no| I[next candidate, then rules and mode]
```

## Decisions & Constraints

### Every spelling pi may open

- Pi tries several spellings and opens the first that exists, and pi versions differ. `piToolPathCandidates` lists the paths of pi 1.7.0 and 1.12.0 without probing which one exists.
- The spellings are: leading `@` stripped or kept, Unicode spaces plain or as written, narrow no-break space before AM/PM, NFD, curly apostrophe, NFD plus curly. `file://` URLs vary their decoded names.
- `write` creates the path it is given, so it gets no macOS variants, only each version's own resolution.
- Candidates over 4096 characters are dropped (except `path`) to bound the work on agent input.

### Where a path really leads

- `realpathLenient` returns the realpath, or, for a path that does not exist yet, the place a write would land.
- It follows dangling links one segment at a time, as the kernel does. A link target, and any `..` in it, start from the link's real folder, not from the folder as written.
- It stops following after 40 links.
- Use it for any new check on a path. Do not use `path.resolve` or Node's `realpath` alone: they cut `..` as text or leave alias paths in place.

### macOS alias paths

- `/System/Volumes/Data/…` (any spelling APFS folds to it) is the same file as the normal path. `stripDataVolume` turns it into the normal path.
- `..` from a data-volume folder goes up on the `/` side when macOS shows that folder in both places (`Users`), and stays on the volume when it does not (`usr`).
- `/.vol`, `/.nofollow` and `/.resolve` are always blocked, because the path does not show which file it opens.

### Protected paths

- A match is lexical, or by realpath on both sides. The protected entry is resolved on each call, so a re-pointed link is honoured.
- On a case-insensitive filesystem (probed, not assumed) names are folded with NFKD and case mapping, including `ẞ` to `ss`. Folding too much only errs toward blocking.

### Searching above a protected path

- `grep` and `find` read hidden files below their folder, so they are blocked on a folder that contains a protected path **that exists**. `/System` and `/System/Volumes` count too, because they contain the data volume.
- Only real paths are compared, because these tools do not follow links below the folder.
- `ls` shows one level of names and stays free there (user decision).

### Deep folders

- A short path can lead, through links, past the kernel's path limit (1024 bytes on macOS), where links can no longer be read. `isTooDeepToResolve` finds this and the floor blocks the call, protected or not.
- A file that `realpath` can open is not treated as too deep.

### Known limits

None of these is fixed.

| Limit | Tracking |
|---|---|
| Deny and ask path rules match one resolved path, not the candidates or the realpath | [#26](https://github.com/javapacr/pi-permissions/issues/26), accepted |
| Not verified on Linux; there is no CI | accepted |
| A protected path that is itself a link through a folder past the path limit does not protect its real location when used directly. The protected path still blocks | accepted, in README |
| Bash checks alias and protected paths where the command would open them. Code inside another program's argument, such as `python -c "open('/.vol/…')"`, is not checked | [bash checks](safety-floor-bash-checks.md), README |
| No regression test for the 40-link limit or for which path the exists check in `containsProtected` looks at | [#34](https://github.com/javapacr/pi-permissions/issues/34), backlog |
| `write` creates the parent folder first, so an empty folder could in theory appear in a protected one (not reproduced) | [#34](https://github.com/javapacr/pi-permissions/issues/34), backlog |
| A name starting `@file://` that is not a valid URL is refused with "Invalid URL" and no floor message. Nothing leaks | [#34](https://github.com/javapacr/pi-permissions/issues/34), backlog |
| A hard link to a protected file, made outside the protected folder, is not matched | README |

## How to Extend / Modify

- **New pi version:** compare its `dist/core/tools/path-utils.js` with `piToolPathCandidates` and add any new spelling or order. Test against pi's own functions with random input, not only hand-picked names.
- **New path tool:** map it in `PI_TO_CLAUDE`. Check which input fields it takes as paths (only `path` is read), and whether it walks folders (then add it to the `grep`/`find` ancestor check).
- **Bash-side checks:** see [safety-floor-bash-checks](safety-floor-bash-checks.md). They share `stripDataVolume`, `isMacAliasPath`, `isTooDeepToResolve` and `realpathLenient`. `isMacAliasPath` expects an absolute, normalized path; apply `stripDataVolume` to realpaths.
- **Self-edit check:** [permission-self-edits](permission-self-edits.md) uses `realpathLenient`, `candidates`, `foldName` and `isCaseInsensitiveFs` from `safety.ts` too. A change there also changes what it asks about.
- **Tests:** plant real links and files in a temporary folder and run new regression tests on the old code first. See `tests/fix-18-*`, `tests/fix-24-*`, `tests/fix-25-*`.

## Related Domains

- [safety-floor-bash-checks](safety-floor-bash-checks.md) — how the floor judges bash commands
- [README: Always-on safety floor](../../README.md#always-on-safety-floor) — user-facing behaviour, config keys, bash checks
- [backlog item11](../backlog/item11.md) — parked matcher gaps (globs, command substitution, compound commands)

## Source Files

- `safety.ts` — floor, link following, alias paths, protected-path matching
- `pi-paths.ts` — port of pi's path resolution and the candidate list
- `canonicalize.ts` — sets `path` and `pathCandidates` for path tools
- `types.ts` — `CanonicalTarget.pathCandidates`

## Evolution

### Check every path pi may open (2027-01-01)

**Why** — The floor checked a single path, so another spelling, a macOS alias, a dangling link or a search from a parent folder could reach a protected file.

**Invariants**

- The floor blocks if any candidate is protected.
- Candidates affect the floor only, never rule matching.
- A path the floor cannot resolve or identify is blocked.

**Decisions**

- `grep` and `find` are blocked above an existing protected path; `ls` is not.
