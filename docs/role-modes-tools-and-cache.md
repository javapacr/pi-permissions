# Role modes: the team-lead tool list, and the external causes of cache misses

Status: analysis, 2026-09-29, branch `feat/ideation-mode` (commits `d3340c1`, `78e7164`).
Design context lives in `.pi/docs/intent.md` (I1–I12, D1–D18, E1–E20); this document does not repeat it.

Evidence sources (all under `$PI_CODING_AGENT_DIR/tmp/role-probe-kit/`):

| Tag | What | Where |
| --- | --- | --- |
| S-P3 | `/team-lead` switch session (newSession), 8 requests | `sessions/2026-09-29T11-22-52-747Z_01a0ece7-3dcb-….jsonl` |
| S-PS | team-lead → production-support exit (newSession) | `sessions/2026-09-29T11-45-09-802Z_01a0ecfb-a4aa-….jsonl` |
| S-CTL | fresh launches, no switch (controls) | `ctl-ideation/…080e….jsonl`, `ctl-production-support/…0774….jsonl` |
| S-DBG | switch sessions with payload dumps (pi-lens on) | `dbg/s/…`, `dbg/p/req-*.json` |
| S-DBG3 | same, launched with `--no-lens-context` | `dbg3/s/…`, `dbg3/p/req-*.json` |
| S-TLG | **new**: in-place `/team-lead` (empty conversation, D7), loader calls, 3 prompts | `tlgate/s/2026-09-29T14-23-26-807Z_01a0ed8c-8e56-….jsonl` |
| L-LENS | pi-lens per-request injection log (`phase: cache_context`) | `~/.pi-lens/latency.log`, `latency.log.1` |

`analyze.sh <session.jsonl>` prints system-message count, first-message tools and skills, and per-request cache hit (`cacheRead_n / (cacheRead+cacheWrite+input)_{n-1}`).

---

## 1. The team-lead tool list

### (a) Intended: the preset (`roles.ts`, `BUILT_IN_ROLES["team-lead"]`)

`tools = [...READ_TOOLS, "write", "edit", "bash", "intercom", "open_session"]`, where `READ_TOOLS` is:

`read, grep, find, ls, ask_user_question, todo, plan_save, plan_submit, annotate, mcp, mcpScript, mempalace*, symbol_search, project_report, module_report, read_symbol, read_enclosing, effective_config`

That is 23 patterns. `mempalace*` is a glob. The allowlist is intersected with the tools that are *active* at apply time (`expandAllowlist(preset, pi.getActiveTools())`). This is deliberate: it lets a launch-time `--tools` narrow the list but never widen it.

- **Skills:** `pi-intercom, herdr, isolate, dispatch-patterns, grilling`. The live list matches (`analyze.sh`: `dispatch-patterns,grilling,herdr,isolate,pi-intercom`).
- **Prompt templates:** none.
- **Agents:** none (`agents: []`). Any subagent spawn is denied by `roleGate` ("Team Lead mode spawns no subagents — open a pane session with open_session instead"), and the `subagent` tool is not in the list anyway.

### (b) Actual: first system message of a live team-lead session (personal profile)

From S-P3 (the same list appears in every newSession-created team-lead session in S-DBG and S-DBG3). There are 25 tools:

```
read, bash, edit, write, open_session, mcpScript,
mempalace-personal_mempalace_search, mempalace-personal_mempalace_diary_write,
mempalace-personal_mempalace_diary_read, mempalace-personal_mempalace_reconnect,
mcp, symbol_search, effective_config, project_report, module_report,
read_symbol, read_enclosing, intercom, todo, ask_user_question,
plan_save, plan_submit, annotate, web_enable, subagents_enable
```

The provider payload has 26 entries. The extra one is pi's internal `__pi_deferred_placeholder__`, not a model-visible tool (`dbg/p/req-01-1790681264353.json`).

The in-place entry path (S-TLG: `/team-lead` typed before any model request) differs. Its first system message has **24** tools: the same list minus `web_enable`. §2.2 explains why, and why that path then records a mid-conversation delta.

### Every difference, explained

| Name | Preset | Live | Why |
| --- | --- | --- | --- |
| `grep`, `find`, `ls` | yes | **no** | These are pi built-ins, but they are not *active* by default. pi's default active set is `read, bash, edit, write`, and the personal profile sets no `defaultTools`. The role engine intersects with the active set, so it never activates them. Correction to the handoff: they are registered, just inactive. |
| `mempalace*` | 1 glob | 4 tools | The glob expands to the four `mempalace-personal_mempalace_*` tools (search, diary_write, diary_read, reconnect). The handoff's "×5" was wrong: it is ×4. |
| `web_enable` | no | **yes** (newSession path) | pi-web-access re-activates its loader. External; see §2.2. |
| `subagents_enable` | no | **yes** (both paths) | pi-subagents re-activates its loader and edits `selectedTools`. External; see §2.2. |
| `lens_diagnostics`, `pi_lens_activate_tools`, `bash_bg`, `jobs`, `agent_bg`, `monitor`, `continue`, `gh_*`, `bg_wait`, `subagent_supervisor`, `job_decide` | no | no | Correctly dropped (the full profile has 38 tools; see S-CTL production-support). |

**Consequence of the two loaders.** They are visible but unusable. Live S-TLG: `subagents_enable` returns `Tool "subagents_enable" is not available in Team Lead mode.` (`roleGate`, `index.ts:859`). Calling `web_enable` is gated the same way (it does not match the preset). The cost is about 2 tool schemas of prompt, plus the model sometimes trying them.

---

## 2. Why pi-lens and the loader extensions cause problems and cache misses

Summary. The system+tools prefix (~21K tokens) is served from cache on every request in every probe. All the measured misses are **tail misses**: the previous request's message tail (~1–1.4K tokens) is re-written once.

| # | Cause | Owner | Effect | Cache impact (opus-5-5) | On models without mid-conversation compat |
| --- | --- | --- | --- | --- | --- |
| C1 | pi-lens transient session-start guidance | **pi-lens** | one-off miss at req2 of switch-created sessions; stolen by other sessions in the same cwd | tail miss, hit 0.94–0.965 | same |
| C2 | `--no-lens-context` ignored | **pi-lens** | the C1 workaround flag does nothing | — | — |
| C3 | loader re-activation (`subagents_enable`, `web_enable`) | **pi-subagents, pi-web-access** | tool-list pollution; the in-place path gets a mid-conversation tool delta | none (hit 1.0) | **miss on each delta** (E7/E8: sonnet-5, glm-5.3) |
| C4 | CLI `--tools` applied after `session_start` | pi core; **mitigated in pi-permissions** | an extra tool (e.g. `bash`) in a launch-narrowed session | none after the mitigation | — |

### 2.1 C1: pi-lens session-start guidance is transient and unpersisted

**Mechanism (code, `~/.pi/personal/npm/node_modules/pi-lens/dist/index.js`):**

1. At `session_start`, a `full`-mode start writes the guidance to a **per-project disk cache**, not a per-session one: `cacheManager.writeCache("session-start-guidance", { content }, analysisRoot)` (l.111809). The file is `~/.pi-lens/projects/<cwd-slug>/cache/session-start-guidance.json`.
2. The first `session_start` of a **process** runs in `quick` mode (l.111223-111228, `isFirstSessionOfProcess` → `"quick"`). Quick mode returns early (l.111459…111595) *before* that write. Every later `session_start` in the same process runs `full` and writes: `newSession` (reason `new`), `/reload`, fork, and resume.
3. On every provider request, the `context` handler (l.132434+) calls `consumeSessionStartGuidance` (l.108383). If content is present it overwrites the record with `{content:""}` and returns a `user` message `[pi-lens automated context — not a user request]…`. The handler inserts it into the outgoing message list (placement `append` / `insert-before-final`). It is **never written to the session file**.

**Why that misses the cache.** Req1 of the new session carries the guidance as its *last* message, so the last cache breakpoint lands on it. S-DBG `req-01-1790681264353.json` has `cache_control` on message index 2, the lens message. On req2 the message is gone (consumed), so the breakpointed prefix `[prompt, framing, lens]` no longer exists. Only the system+tools breakpoint matches, and the whole req1 tail is re-written:

| Session | req1 read / write | req2 read / write | req2 hit |
| --- | --- | --- | --- |
| S-P3 team-lead switch | 21091 / 1353 | 21091 / 1391 | 0.940 |
| S-DBG team-lead switch | 12556 / 9351 | 20985 / 653 | 0.958 |
| S-DBG3 team-lead switch (`--no-lens-context`) | 20985 / 944 | 20985 / 912 | 0.957 |
| exit to default (S-DBG) | 30735 / 1127 | 30735 / 1092 | 0.965 |
| S-PS exit to production-support | 30735 / 1453 | 30735 / 1565 | 0.955 |
| **control** S-CTL fresh ideation launch | 0 / 20550 | 20550 / 239 | **1.000** |
| **control** S-CTL fresh production-support launch | 17490 / 13670 | 31160 / 239 | **1.000** |

The frozen `cacheRead` at req2 is the signature: the lost tokens are *all* of req1's tail (framing, handoff summary, recall, prompt), not just the ~200-token (≈867-char) guidance.

**Why only switch-created sessions miss (L-LENS).** The log records `injectionSources` per request. In the probe window (11:20–11:50Z), turn 1 carried `session-guidance` in exactly the newSession-created sessions (`01a0ece7-3dcb`, `01a0eceb-455d`, `01a0ecef-5636`, `01a0ecf2-d913`, `01a0ecf4-fe4c`, `01a0ecfb-a4aa`). Those are same-pid replacements. Every fresh process (`01a0ece6-827d`, `01a0ecea-080e`, `01a0ecea-0774`, `01a0ecea-f456`, `01a0ecf2-98ca`, `01a0ecf4-cfba`) got `none`, which matches the quick-mode early return. Launched sessions (ideation via `open_session`) are fresh processes, so they are unaffected.

**Cross-session theft (new finding).** The cache key is the project dir, so *any* pi-lens session in the same cwd consumes the guidance. L-LENS: the probe pane `/reload`ed at ≈11:41:31Z (pid 24902, `full` start, guidance written). At 11:41:45Z the **orchestrator session** `01a0eca9` (pid 65480, a different process in the same worktree) received `session-guidance+turn-findings` at its turn 193. The probe's post-reload turn at 11:41:51Z got `none`. The orchestrator then paid a tail miss on its next request: 11:42:45Z, `cacheRead` stuck at 522,643, hit 0.997, 1,634 tokens re-written. So the miss can land on a bystander session, and the session the guidance was meant for never sees it.

**Side issue.** The guidance advertises `lens_diagnostics` (S-DBG payload), which team-lead and ideation deliberately do not have.

**Recommended fix (pi-lens, upstream):**
1. Make the delivery replay-stable. Either persist it (return it from `before_agent_start` as a custom message, which pi stores in the session and replays at the same position), or keep re-injecting it at the same position on every request of that session instead of consume-once. Either way req2's prefix equals req1's.
2. Key the record by **session id** (or pid+session), not by project dir, so concurrent sessions in one cwd cannot steal it.
3. Optional: skip or trim guidance that names tools not active in the session.

**Local workaround (until upstream):** `PI_LENS_NO_CONTEXT_INJECTION=1` in the environment of role/probe sessions, or `contextInjection.enabled: false` in pi-lens config. The env var is checked first, at factory time (`resolvePiLensFlagWithSource`, l.13189), so it avoids C2. Not live-verified. Trade-off: this also turns off turn-end and test-findings injection.

### 2.2 C2: `--no-lens-context` is not honoured

The handoff recorded that the miss persists with `--no-lens-context`; the cause is that the flag has no effect at all. L-LENS shows `injectionEnabled: true` on every request of both `--no-lens-context` processes (pid 60469 = dbg2, pid 66637 = dbg3; launch commands are in the prior session transcript). pi-lens computes the flag **once, in the extension factory**: `let contextInjectionEnabled = !getLensFlag("no-lens-context")` (l.131091). `getLensFlag` reads `pi.getFlag(name)`. pi applies CLI extension-flag values *after* extensions load (`applyExtensionFlagValues`, fed from `parsed.unknownFlags`), so at factory time the value is still the registered default. That the value is unset at factory time is inferred from pi's code path; the log shows the outcome directly.

**Recommended fix (pi-lens):** read the flag lazily, in `session_start` or inside the `context` handler, not in the factory. The `/lens-context-toggle` command already mutates the same variable at runtime, so that path works.

### 2.3 C3: loader re-activation by pi-subagents and pi-web-access

**Code:**
- pi-subagents `src/extension/tool-activation.ts:103-109`: in **every** `before_agent_start`, it runs `selectedTools ??= [...getActiveTools()]`, pushes `subagents_enable` into `event.systemPromptOptions.selectedTools`, and `setActiveTools([...active, "subagents_enable"])` if it is missing.
- pi-web-access `tool-activation.ts:123-130` (both the `~/.pi/agent/npm` and `~/.pi/personal/npm` copies): in **every** `before_agent_start`, it runs `setActiveTools([...active, "web_enable"])` if missing and `loaderSelected`. In `session_start` (`selectFromSession`) it also re-adds the loader for fresh sessions (`loaderSelected = !declared || declared.has(LOADER)`).

**pi's rule that decides the outcome** (`agent-session`, `emitBeforeAgentStart` caller): if any handler *explicitly edits* `event.systemPromptOptions.selectedTools`, that list wins for the turn. Otherwise the live `setActiveTools` loadout wins. pi-subagents always makes an explicit edit.

**What this does to pi-permissions' mitigation.** pi-permissions narrows the tools at `session_start` and re-applies once in the first `before_agent_start` via `setActiveTools` (`index.ts:810-814`). That re-apply is a *live-loadout* change, and pi-subagents' explicit `selectedTools` edit overrides it for that turn. So:

- **newSession path (S-P3, S-DBG, S-DBG3).** pi-web-access's `session_start` re-adds `web_enable` after pi-permissions narrowed. The turn-1 `selectedTools` snapshot therefore contains it, pi-subagents appends `subagents_enable`, and both land in the first system message. On later turns the same pair is re-added each time, so the set is stable: 1 system message, no delta, hit 1.0 (S-P3 req3–8).
- **In-place path (S-TLG, new probe).** `/team-lead` narrowed the tools *after* all `session_start` handlers, so the turn-1 snapshot lacked `web_enable`. pi-subagents appended `subagents_enable`, giving 24 tools. On the next prompt pi-web-access re-added `web_enable`, and pi recorded a **mid-conversation tool delta**: `system_messages=2`, delta `14:24:37Z web_enable+`. Hit stayed 1.0 only because claude-opus-5-5 sets `supportsMidConvoToolChanges` (E7/E8). On claude-sonnet-5 or glm-5.3 this delta breaks the prefix, which violates D5.

The ideation preset is *not* polluted: it allowlists `web_*`, `subagents_enable`, `subagent_supervisor` and `bg_wait` (S-CTL ideation: 22 tools, all matching the preset).

**Recommended fix (pi-subagents and pi-web-access, upstream).** The loaders exist to survive an *accidental* drop by another extension. They cannot tell that apart from a *policy* drop. Options, best first:
1. Re-add the loader once per session (at `session_start`, before any request) and never in `before_agent_start`. A later drop is then respected. This also removes the per-turn `setActiveTools` churn.
2. Honour an opt-out signal: a shared `pi.events` topic such as `tool-policy:deny` (names), or a check for "the loader was active and something removed it, so leave it". pi-web-access already has half of this (`loaderSelected`, derived from the transcript for resumed sessions, #462). Extend it to a live drop.
3. pi-subagents: don't write `event.systemPromptOptions.selectedTools` when the loader is already active. The explicit edit is what makes it override every other extension's `setActiveTools` for that turn.

**Candidate pi-permissions mitigation (unverified, order-dependent).** In every `before_agent_start` (not just the first), set `event.systemPromptOptions.selectedTools` to the allowlist-filtered list, which is an explicit edit, and `setActiveTools` the same list. If pi-permissions' handler runs after the loaders, the loadout is identical every turn: no pollution, no delta. If it runs before them, the loaders win again. Handler order follows extension load order, which differs between a `-e` probe and a package install. Needs a probe before adoption.

**Resolved for the in-place path.** The empty-conversation in-place switch (D7) is gone. `/team-lead` entry and exit now always open a `newSession`; with no conversation yet, the summary is skipped and the new session gets the plain role framing. So only the stable newSession behaviour above remains: the loaders stay listed but no delta is recorded. Test: `ROLES: /team-lead with no conversation yet still opens a newSession, without a summary`. Live re-check (`tlfix/s/2026-09-29T14-45-06-347Z_01a0eda0-62ab-….jsonl`): `/team-lead` typed before any message, then 3 prompts. Result: carrier `team-lead`, `parentSession` set, framing `team-lead-context`, 25 tools, `system_messages=1`, no delta, hit 1.0 on every request. That session's req2 hit of 1.0 does *not* show C1 gone. L-LENS shows the analysing session `01a0ed86` (same worktree) consumed its guidance at 14:45:12Z, 9 s before the probe's first request. That is a second observation of the cross-session theft.

### 2.4 C4: CLI `--tools` ordering (pi behaviour, already mitigated)

pi applies `--tools` after the extension's `session_start`, so a launch-narrowed session could keep a tool that pi-permissions had removed, e.g. `bash`. pi-permissions re-applies the allowlist in the first `before_agent_start`, intersected with the active set, so it never widens a `--tools` narrowing. Live-verified earlier: `--tools read,grep,bash` plus ideation gave a first system message of `read,grep` only. Note that C3 shows this first-turn re-apply is not authoritative when another handler edits `selectedTools`. For launched sessions that is harmless, because pi's native `--tools` allowlist already filters the loaders.

---

## 3. Ownership and next steps

| Cause | External? | Action |
| --- | --- | --- |
| C1 pi-lens transient guidance + cross-session theft | yes (pi-lens) | upstream issue: replay-stable delivery + per-session key; locally `PI_LENS_NO_CONTEXT_INJECTION=1` for role sessions |
| C2 `--no-lens-context` ignored | yes (pi-lens) | upstream issue: read flag lazily |
| C3 loader re-activation | yes (pi-subagents, pi-web-access) | upstream issues per §2.3; pi-permissions candidate mitigation needs an order probe |
| C3 delta on in-place `/team-lead` | **pi-permissions** (D7 path exposed it) | **fixed**: the in-place shortcut was removed; role switches always open a `newSession` (§2.3) |
| C4 `--tools` ordering | pi core, mitigated | none |

Not re-probed here, still open from the handoff: `ctrl+shift+m` staging in non-team-lead roles; `open_session` with a branch from a non-worktree cwd; two messages on the team-lead exit turn; `open_session` prompting on every call under the default baseline.
