---
domain: project-files-only-tighten
parent: null
type: domain
related:
  - permission-self-edits
last-reviewed: 2027-01-02
---

## Overview

A project's files can make a permission mode stricter, never looser. This holds for the session's `defaultMode` and for the modes of subagents.

Modes from strict to loose: `default`, `acceptEdits`, `bypassPermissions`. The user-facing tables are in [README: Project files can only tighten](../../README.md#project-files-can-only-tighten).

```mermaid
flowchart TD
    A[agent to start or running] --> B[lookup with all files]
    A --> C[lookup with the user's own settings]
    B --> D[stricter of the two]
    C --> D
    D --> E{stricter than the full lookup?}
    E -->|yes| W[warning]
```

**Why** — A project is content the user opened, not a choice the user made.

## Decisions & Constraints

### `defaultMode`

`loadRules` takes the user's mode from the pi-user file, or `bypassPermissions` when it sets no valid one. `dropLooserDefaultMode` drops a `defaultMode` in the project or local file that is looser than that, or is not a mode, and records a warning. Equal or stricter values stay. Each file is compared with the user's mode, not with the other file, so the local file still wins over the project file. Flags, the picker and the cycle key are not limited.

### Two lookups

Both the full and the user-only lookup run, and the stricter result wins.

- `userOnly` (`child.ts`) sets `isUserOnly`, replaces `children` with the pi-user file's own (`userChildren`), and drops the parent's handed-down entries.
- A project's `children` block replaces the user's in the merged config. `userChildren` keeps the user's entries as a limit.
- The session's mode (`inherited`) stays in both, so an agent the user set no mode for is no looser than the session.
- `resolveChildMode` is the full lookup (`lookUpMode`) held to `userMode`.
- `earlierPin` (`earlier-pins.ts`) does the same for the older per-agent lookup (`lookUpPin`). The user-only form still reads `.pi/agents` and `.agents` of the home folder. What this lookup finds only tightens.

### Claimed names

A project agent file can answer to the name of one of the user's agents, through `name`, `package` or `aliases`. A child cannot tell by which name it was started. So when the full and the user-only lookup find different files, `userMode` takes the strictest of the user's modes for all names of the project file that are the user's, and for the name used.

When the full lookup finds no file and the project can bring agents (a `.pi` or `.agents` folder, or a `package.json` that names some: `mayHoldUnreadAgent`), the name, and what follows a package in it, is also tried as a short name or alias of the user's agents (`unreadAgentMode`): pi-subagents may read a project file that this extension cannot (README, Known gaps).

### A single start looser than the session

`limitedMode` (`index.ts`) holds every start to the session's mode. One exception: a single start (not `tasks` or `chain`) of an agent for which `isPinnedByUser` is true. That needs a pin in the user-only lookup, and the full lookup must find one too, so that a project file without a mode cannot hide it. A pin that only a project sets never lifts the limit.

### What children get

- The spawn policy carries the session's mode, the merged `children.agentModes`, and the modes of started agents with the names used. The started modes are already held to the user's settings.
- The binding carries the call's limit and the mode of each agent the call names.
- The user's own entries are not handed down. A child loads the pi-user file itself and runs both lookups again.
- A child whose agent is unknown takes the strictest mode of all entries, the user's and the project's, and of the started agents.

### Warnings

`onIgnored` gets `ignoredWarning` when a looser value did not apply. It names the agent, the ignored mode, the limit and where to set it.

- A session shows it once (`warnOnce`), when it checks a start.
- A child has no UI. The warning goes into the block reason of a call that the mode blocks.
- An equal or stricter value gives no warning.
- A dropped `defaultMode` is a load issue and shows as a warning once.

### Limits

Only modes are limited. Allow rules in project files work as before. Gaps in finding agent files are listed in the README's [Known gaps](../../README.md#known-gaps).

## How to Extend / Modify

- **New project setting that can set a mode:** leave it out of `userOnly`, or it becomes part of the user's limit. Check both `agentDirs` and `agentOverrideDirs`.
- **New lookup:** run it twice and take the stricter result. Use `once` keys that keep the two apart (`user ` prefix).
- **New caller of a lookup:** pass `userChildren`.
- **The self-edit check** runs these lookups too: see [permission-self-edits](permission-self-edits.md).
- **Tests:** `tests/w3-project-tighten.test.ts` and `tests/w3-default-mode.test.ts`. `tests/w3-scenarios.ts` builds repeatable random setups where the user and the project both set modes. It starts each agent with the project's files, and again without its `children` blocks and agent files (`limitOf`; in the background if the first start is refused). The test asserts that the mode with the project is never looser.

## Related Domains

- [permission-self-edits](permission-self-edits.md): asks before the agent changes these files
- [README: Project files can only tighten](../../README.md#project-files-can-only-tighten): tables and upgrade notes
- [README: Child policy](../../README.md#child-policy-pi-subagents): how children get their mode

## Source Files

- `loader.ts` — `dropLooserDefaultMode`, `userChildren`
- `child.ts` — `lookUpMode`, `userOnly`, `resolveChildMode`, `ignoredWarning`
- `earlier-pins.ts` — `lookUpPin`, `earlierPin`, `isPinnedByUser`
- `index.ts` — `limitedMode`, spawn policy, binding, warnings
- `spawn.ts` — the spawn policy
- `tests/w3-scenarios.ts` — random setups for the never-looser test

## Evolution

### Project files can only tighten modes (2027-01-02)

**Why** — A project's config or agent file could run the session or a subagent looser than the user had set.

**Invariants**

- With a project's settings, no mode is looser than without them.
  One accepted case: the user loosened an agent by its full name, a project file gives that agent a short name or alias, and it is started by that name where the session does not see the start (a workflow inside a subagent, a resumed run). It runs in the mode the user set for the full name. Without the project, no agent has that short name.
- A project cannot hide a user setting by replacing `children` or by taking an agent's name.
- The user's pi-user file and user agent files can still loosen.
