# item9 — R5: config self-modification under acceptEdits

**Status:** done (#40) · **Effort:** L · **Origin:** monorepo backlog R5 (accepted follow-up, post-rollout); NOTES.md parking-lot line

## Problem

An agent can edit its own permission config: `.pi/permissions.local.json` is hot-reload-visible, so a model (or a prompt-injected turn) can strip its own deny rules or add self-allows; `.pi/agents` frontmatter (`permissionMode`) can grant bypass. Under `acceptEdits` the file edit itself does not even prompt. Parity-with-today is acknowledged (zackify had the same hole) — this is hardening, not a regression fix.

## Priority note

The `useDefaults` floor opt-out (pi-user `permissions.json`, W2) raises this item's priority: an agent that can edit that file can switch off the seed rules and the safety floor, so config self-modification now reaches the floor itself (epic risk R3: floor opt-out plus agent self-edit).

## Design

`self-edit.ts` runs in the evaluator after the floor and deny rules and before ask and allow rules, in every mode.

- Edit and Write prompt for a pi permission file, and for an agent file when the edit changes the mode of a name the file answers to. The edit is applied in memory and looked up before and after with the same code a spawn uses.
- A file that hides the agents beside it (`.git`, `.pi` or `.agents` in an agent folder) prompts too.
- Bash prompts when a word names a permission file, an agent file or an agent folder, even to read it, or when two words name the file and its folder (`cp x/permissions.json .pi`). The read tools stay free.
- The prompt offers only `Allow now` and `Deny`, and nothing is cached or saved. In a subagent or without a UI the call is denied with a reason.

Not covered (README, "Permission files are protected"): scripts, MCP and extension tools that write files, whole-folder commands such as `rm -r .pi`, and values only the shell knows.

Rejected: blocking these files in the floor (the user could not approve a change), and prompting only under acceptEdits (bypass is the default mode).

## Acceptance criteria

- [x] Design with a chosen mechanism and explicit non-goals (epic #37, decision D16).
- [x] Adversarial tests: agent-initiated writes to `.pi/permissions.local.json` / `.pi/permissions.json` / `.pi/agents` frontmatter cannot relax the agent's own enforcement unasked.
- [x] Human workflows (dialog persistence, hand editing) unbroken.

## Evidence / log

- 2026-08-28 accepted as post-rollout follow-up (parity-with-today noted).
- Done in #40: `tests/w3-self-edit.test.ts`, W3-101 to W3-107.
