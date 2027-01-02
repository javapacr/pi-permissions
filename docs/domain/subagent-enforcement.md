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
- **Start:** pi runs `session_start` handlers in load order and waits for each. Listed first, pi-subagents would resume workflows before this extension's turn. It emits events for both: `subagents:rpc:v1:ready` with the session, where the rules load and the policy is published, and another before each start (`subagent:async-started` for workflows, two more for commands and delegated starts), where the guard is registered. Registering at the first would take the one registration from an extension listed between the two.
- **End:** pi-subagents may stop its workflows only after this extension's `session_shutdown`. A top-level session's registration and policy therefore stay until the extensions of the next one in the process load (`releaseEndedSessions`, `dropEndedPolicies`).
- `requireForAllRunners` is not set. It would refuse external runners and children placed with `machine`. That decision is open in [#29](https://github.com/javapacr/pi-permissions/issues/29); the one place to set it is the `register` call in `required.ts`.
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

The guard publishes only in the second, and only once its child starts an agent. It cannot tell a foreground child in a runner process from a background one: both have `PI_SUBAGENT_CHILD=1`. In the shared one its mode would limit its parent's other children: a resume, a schedule tick, or any later start in a runner process. For the guard the parent's own policy counts alone. For `index.ts` copies it only tightens what the shared one says, so they are never looser than before #29.

Without session files (`--no-session`) a foreground child takes the strictest policy among the sessions that have none and started an agent.

### `Agent` rules in the child

The policy carries the parent's `Agent` deny and ask rules, and which starts passed them. `refusingRule` decides. The guard throws in `session_start`, before the first prompt. Where the system prompt names several agents, `before_agent_start` settles the name and every tool call is blocked instead.

The child knows only its real name, and the call may have used another. `agentNamed` asks pi-subagents (`pi-subagents/preflight`) which agent a name stands for. If that fails for a start the user approved at an ask rule, `answeredUntraced` is set and ask rules no longer refuse, because the alternative is to refuse what was just approved. Only the top-level session records approvals: a child's own ask rules refuse, so what passes them was asked of nobody.

`structured_output` is free in a child that only has the guard: it returns the child's result, and those children could call it before they were checked at all.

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
- The guard, the rules and the mode are in place before pi-subagents resumes a workflow, in either load order. An old pi-subagents without the ready event gets a warning instead (`lateWarning`).
- A child that starts while its session ends is guarded. A child resumed later follows the session that resumes it, not the ended one.
- A foreground child does not change what its parent's other children get.

**Decisions**

- The block on foreground children stricter than bypass stays, although their mode could now be enforced. Lifting it is left to #41 and #42.
