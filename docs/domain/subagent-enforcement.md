---
domain: subagent-enforcement
parent: null
type: domain
related: []
last-reviewed: 2027-01-02
---

## Overview

How modes, rules and the safety floor reach a subagent, whatever started it. What users see is in [README: Child policy](../../README.md#child-policy-pi-subagents); this page is about how it is built.

## How It Works

### Two checks

1. **The parent's hook** judges the tool calls that start agents (`checkSpawn` in `index.ts`). It can prompt, but it misses starts without such a call, and the launch offer of a workflow child leaves details out.
2. **The copy in the child** judges every tool call of that child, and also whether the child may run at all.

### Getting into the child

`requireInChildren` (`required.ts`) registers `guard.ts` for the session with pi-subagents. pi-subagents snapshots that list per launch, passes it on to nested and resumed children, and refuses a start when the file fails to load or its `session_start` throws.

- pi-subagents is found by the files that registered its tools and commands, and the function is resolved from that package. A bare import does not resolve between two git installs.
- `requireForAllRunners` is not set. It would refuse external runners and other machines. That decision is open in [#29](https://github.com/javapacr/pi-permissions/issues/29); the one place to set it is the `register` call in `required.ts`.
- A failed registration becomes `Requirement.problem`. `unguarded` turns it into a block for starts that can run in the foreground.

### Two copies in one child

`guard.ts` is a file of its own so that a child can tell why it was loaded:

| Child | Copies | Which acts |
| ----- | ------ | ---------- |
| foreground | `guard.ts` | `guard.ts` |
| foreground, agent lists `index.ts` | both | `index.ts`, which also keeps the child no looser than `defaultMode`, as before #29 |
| background | both | `index.ts` |
| background, `extensions: []` | `guard.ts` | `guard.ts` |

`standsBy` makes the guard yield when `index.ts` marked the session as running. Two active copies would take each other's published policy for that of a sibling.

### Whose policy counts

Sessions in one process share the environment variable that holds the spawn policy. A child looks its parent up by session file (`sessionPolicy`), and falls back to the environment. Without a parent file (`--no-session`) it takes the strictest of what it finds.

### `Agent` rules in the child

The policy carries the parent's `Agent` deny and ask rules, and `answered`: the agents whose start passed them. `refusingRule` decides. The guard throws in `session_start`, before the first prompt. Where the system prompt names several agents, `before_agent_start` settles the name and every tool call is blocked instead.

## How to Extend / Modify

- **New way to start a child:** nothing to add for local children. Add a parent check only if the start can prompt.
- **New field in the spawn policy:** add it to `validHanded`, `strictestPolicy`, and the two publish functions in `index.ts`.
- **Tests:** `tests/fix-29-required-children.test.ts`; `tests/fixtures/pi-subagents/` stands in for the package. The harness marks each session as guarded unless `unguarded` is set.

## Related Domains

- [README: Child policy](../../README.md#child-policy-pi-subagents)

## Source Files

- `required.ts` — registration, problems and their reasons, which copy runs
- `guard.ts` — the entry pi-subagents loads
- `spawn.ts` — spawn policy, `refusingRule`, session policies
- `index.ts` — `checkSpawn`, `findParentPolicy`, `standsBy`, `unguarded`

## Evolution

### The extension loads itself into every local child (2027-01-02, #29)

**Why** — pi-subagents loads none of the parent's extensions into foreground children, so a foreground child of a bypass session skipped deny rules and the safety floor.

**Invariants**

- No start is looser than before.
- A failure to register blocks foreground starts and is reported. It never passes silently.

**Decisions**

- The block on foreground children stricter than bypass stays, although their mode could now be enforced. Lifting it is left to #41 and #42.
