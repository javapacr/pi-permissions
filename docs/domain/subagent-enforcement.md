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

`registerGuard` (`index.ts`) registers `guard.ts` for the session with pi-subagents, through `prepareRequirement` (`required.ts`). pi-subagents snapshots that list per launch, passes it on to nested and resumed children, and refuses a start when the file fails to load or its `session_start` throws.

- pi-subagents is found by the files that registered its tools and commands, and the function is resolved from that package. A bare import does not resolve between two git installs. Each file is imported once (`subagentsModule`): of two imports of one file under way at the same time, pi's loader (jiti) gives the second `undefined`.
- Where `--tools` hides its tools and `enableSlashCommands: false` its commands, its `ready` event shows it. The event names no path, so `emittingPackage` takes the package from the files on the call stack: pi's event bus calls listeners synchronously. Without a package named `pi-subagents` there, the session warns.
- **Start:** pi runs `session_start` handlers in load order and waits for each. Listed first, pi-subagents starts children before this extension's turn. Its events show that:
  - `subagents:rpc:v1:ready` carries the session. The rules load there, synchronously, and the session's policy is published.
  - The guard registers at the first start: `subagent:async-started` comes before the first child of a workflow, two more events before those of commands and delegated starts. A single background start reads the registration before it is announced, so for those the request counts (`subagents:rpc:v1:request`). Registering at `ready` would take the one registration from an extension listed between the two.
  - The start does not wait for pi-subagents' function to load. `claimSession` writes the same entry straight into pi-subagents' registry (version 1 of it), and the function replaces it once loaded. That entry relies on an internal format: when pi-subagents changes it, only these early starts lose the guard, and `heldByAnother` has to follow as well.
- **End:** pi-subagents may stop its workflows only after this extension's `session_shutdown`. A top-level session's registration and policy therefore stay until the extensions of the next one in the process load (`releaseEndedSessions`, `dropEndedPolicies`). An `index.ts` that loads before pi has dropped the ended session's extensions (`sessionEnding`) may be in one of its children, so it releases nothing.
- `requireForAllRunners` is not set. It would refuse external runners and children placed with `machine`. That is decided and comes with [#59](https://github.com/javapacr/pi-permissions/issues/59): refused by default, with a setting in the user's own file. The places to set it are the `register` call and `claimSession` in `required.ts`.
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

Two environment variables carry policies, so background runners inherit them:

- `PI_PERMISSIONS_SPAWN_POLICY` holds one policy for a whole process. Top-level sessions and every `index.ts` copy publish there.
- `PI_PERMISSIONS_SESSION_POLICIES` holds one policy per session, by session file. A child finds its own parent there by `parentSession` in its header (`findParentPolicy`).

The guard publishes only in the second, and only once its child starts an agent. It cannot tell a foreground child in a runner process from a background one: both have `PI_SUBAGENT_CHILD=1`. In the shared one its mode would limit its parent's other children: a resume, a schedule tick, or any later start in a runner process. For the guard the parent's own policy counts alone. For `index.ts` copies it only tightens what the shared one says: `setChildMode` resolves the mode under each policy and takes the strictest. Merging them first is not enough, because a mode set for one agent beats the session's mode, and a lead's looser one would win where the child has no file for itself. For the same reason `strictestPolicy`, for what a child hands on, passes the lead's own entries as `limits`, which only tighten: as `agentModes` they would beat a stricter `permissionMode` in an agent's file.

Until `session_start` the shared variable stays on default mode, as before #29. The guard goes by the session's own policy, which has the real mode from the `ready` event on.

A changed rule file renews the published policies by itself (`refreshPolicy`), because `/run`, schedules and RPC starts come without a tool call. The watcher stays dirty, so the next tool call still reloads and clears the session's approvals.

Without session files (`--no-session`) a foreground child takes the strictest policy among the sessions that have none and started an agent.

### `Agent` rules in the child

The policy carries the parent's `Agent` deny and ask rules, and which starts passed them. `refusingRule` decides. The guard throws in `session_start`, before the first prompt. Where the system prompt names several agents, `before_agent_start` settles the name and every tool call is blocked instead. A child without a name might be any agent, so every rule counts for it. A session that has neither a name nor the guard is no child: a pi started from a subagent's shell inherits its environment, and no `Agent` rule stops it.

The child knows only its real name, and the call may have used another. `agentNamed` asks pi-subagents (`pi-subagents/preflight`) which agent a name stands for. If that fails for a start the user approved at an ask rule, `answeredUntraced` is set and ask rules no longer refuse, because the alternative is to refuse what was just approved. Only the top-level session records approvals: a child's own ask rules refuse, so what passes them was asked of nobody.

`structured_output` and `contact_supervisor` are free in a child that only has the guard: they return the child's result and ask its supervisor, and those children could call them before they were checked at all.

## How to Extend / Modify

- **New way to start a child:** nothing to add for local children. Add a parent check only if the start can prompt.
- **New field in the spawn policy:** add it to `validHanded`, `strictestPolicy`, and the two publish functions in `index.ts`.
- **Tests:** `tests/fix-29-required-children.test.ts`; `tests/fixtures/pi-subagents/` stands in for the package. `required: true` boots `guard.ts` itself; only for a background child with `index.ts` does the harness mark the guard as running (`guarded`).
- **Random comparison with main:** `tests/fix-29-scenarios.ts` starts agents below a foreground lead, with the guard in that lead and without it (main). `tests/fix-23-scenarios.ts` has no lead with the guard and cannot show a difference there.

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

- No child is looser than before, whatever its parent is: each mode is resolved under every policy the child has, and the strictest counts.
- A failure to register blocks foreground starts and is reported. It never passes silently, except with a pi-subagents that does not announce its sessions while its tools and commands are hidden.
- The guard and the rules are in place before pi-subagents resumes a workflow or starts what another extension requests, in either load order. An old pi-subagents without the ready event gets a warning instead (`lateWarning`).
- A child that starts while its session ends is guarded. A child resumed later follows the session that resumes it, not the ended one.
- A foreground child does not change what its parent's other children get.

**Decisions**

- The block on foreground children stricter than bypass stays, although their mode could now be enforced. Lifting it is left to #41 and #42.
