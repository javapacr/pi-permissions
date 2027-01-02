# FS0 build notes (for the orchestrator / FS1 builder)

Date: 2026-08-31 · Charge: `~/.pi/tmp/fs0-charge.md` · Backlog: `../docs/pi-permissions-backlog.md`

## What was built

- Faithful port of zackify v1.0.6 `extensions/index.ts`, split into:
  - `index.ts` — factory + flags + config load + plan-mode machinery +
    always-on safety + approval prompting + `tool_call` enforcement;
  - `modes.ts` — mode definitions, custom-mode normalization, Shift+Tab
    ordering, mode fallback helpers (exported; the only new `export` keywords).
  No logic changes; minimal-diff port for future upstream comparison.
- Bridge engine grafted verbatim into `reference/` (provenance header
  prepended to each file, `reference/README.md` explains status).
- Typed throwing stubs for every FS1–FS3 module (`canonicalize.ts`,
  `loader.ts`, `rules/*`, `safety.ts`, `ask.ts`, `persist.ts`).
- `tests/` guards: manifest string-array trap, entrypoint default export,
  mode set (incl. dormant plan), stub export+throw markers, reference
  provenance headers.
- Test runner: `node:test` + native TS type-stripping. No vitest — deps are
  only `typescript`, `@types/node`, `@earendil-works/pi-coding-agent`
  (type-only; satisfies the authoring skill's runtime-import constraints:
  extension code imports only `@earendil-works/pi-coding-agent` as
  `import type` plus `node:*` builtins).

## FS1 handoff notes / known FS0 limitations

- **Config paths still upstream-hardcoded**: `loadConfig()` reads
  `~/.pi/agent/extensions/permissions.json`, cwd `.pi/extensions/permissions.json`,
  `~/.pi/agent/settings.json`, cwd `.pi/settings.json` — verbatim zackify
  paths. It does **not** honor `PI_CODING_AGENT_DIR`. Consequence: a probe
  session under an isolated agent dir still reads the *real*
  `~/.pi/agent/settings.json` (`piClaudePermissions` block). Harmless for
  load acceptance (unknown keys ignored, defaults apply), but a fidelity
  caveat for behavioral probes. Fixing this is FS1 loader work (D6
  scopes).
- **Plan mode is dormant, not deleted**: all 4 zackify modes ported; FS2
  deletes plan and reworks the set per D1/D2. `tests/modes.test.ts` documents
  this so the FS2 deletion shows up as a deliberate test change.
- **Safety floor still lives in `index.ts`** (`enforceAlwaysOnSafety`,
  catastrophic/rm-rf/protected-path checks, `promptApproval`). FS3 extracts
  it to `safety.ts`/`ask.ts` and adds read gating.
- **`reference/` is excluded from tsc** (`tsconfig.json`) and never imported.
  Do not import it from live code; FS1 supersedes it and may delete it.
- **`import type` discipline**: node type-stripping requires type-only
  imports as a separate `import type { … }` statement — a mixed
  value/type import from `./modes.ts` would pass tsc but break `npm test`
  at runtime. Keep the two-statement form used in `index.ts`.
- **Node requirement**: `npm test` needs node ≥ 22.6 (native `.ts` execution;
  this machine runs v26.6.0). Relative imports must carry explicit `.ts`
  extensions (`allowImportingTsExtensions` + `noEmit` in tsconfig).
- **Entry manifest**: `"pi": { "extensions": ["./index.ts"] }` — string array
  (the silent-drop trap from the pi-mempalace incident);
  `tests/manifest.test.ts` is the standing guard.
- Git: local repo, branch `main` (matches siblings), two commits, **no
  remote configured** (orchestrator adds `javapacr/pi-permissions` at push
  time — rollout is FS6). `package-lock.json` is committed (majority sibling
  convention: pi-tool-prompt, pi-mempalace, pi-env-loader commit it).
- Monorepo root `.gitignore` does not yet list `/pi-permissions/` — the FS0
  builder may not edit outside this repo; the orchestrator owns that line.

## Deviations from the FS0 charge/spec

- None functional. Choices within granted latitude:
  - `node:test` over vitest (node 26 native TS support; leaner install).
  - Stub function names/signatures are provisional — FS1 reworks them; the
    stubs exist to prove the module graph and give FS1 honest anchor points.
- `npm test` runs `node --test tests/*.test.ts` (shell-expanded file list),
    not the spec's `node --test tests/` — node 26 rejects the bare-directory
    form as a module entry (MODULE_NOT_FOUND). Glob and cwd-discovery forms
    verified green.
- Probe-dir action (manager, outside this repo): copied `~/.pi/agent/auth.json`
    → `~/.pi/tmp/pi-permissions-probe/auth.json` (mode 0600 preserved) because the
    probe agent dir shipped with no auth — any model call exited at "No API key".
    It contains a live API key: **delete it when the probe profile retires
    (post-FS6)**. Note the builder-session sandbox still blocks the provider
    endpoint, so headless model round-trips remain impossible from the builder
    pane; the copy primarily enables the orchestrator's Herdr-tab probe.

---

# FS1 build notes (rule engine core)

Date: 2026-08-28 (system clock; the research/backlog docs carry a misdated
2026-08-31 header) · Charge: `~/.pi/tmp/fs1-charge.md`

## What was built

- `types.ts` (new) — shared shapes: `ParsedRule`, `RuleIssue`, `CompiledPath`,
  `CanonicalTarget`, `EvalResult`, `LoadedConfig`, `PiConfigKeys`, `McpRegistry`.
- `rules/parse.ts` (new) — Claude rule-string parser. Every known form of the
  grammar; invalid/unsupported specs return counted issues (bridge
  silent-skip defect fixed). Write(path) rejected (never consulted, Claude
  parity); `WebSearch(x)`, param forms, `mcp__…(…)`, `Agent(*)`, partial
  tool-name globs, unknown-tool specifiers → issues. Grep/Glob/Find/Ls fold
  into Read. `*`/`mcp__*` tool-globs: deny/ask only.
- `rules/bash.ts` — glob→regex with Claude word-boundary prefix semantics:
  trailing ` *` / `:*` compiles to `^P(?:\s.*)?$` (matches bare `P` too);
  glued `ls*` compiles `^ls.*$` (matches `lsof`); mid-`*` stays `.*`; exact
  otherwise. PowerShell case-insensitive (opt-in via tool name).
- `rules/paths.ts` — gitignore-style matcher, segment-DP with `**`. Anchors
  `//` (fs root), `~/` (home), `/` (source-scope anchor dir), `./`+slash-forms
  (cwd), bare = any depth. Trailing `/**` (or `/`) also matches the named
  root. Claude depth asymmetry: cwd-relative patterns with leading literal
  segment get any-depth matching for deny/ask only.
- `rules/webfetch.ts` — dot-bounded domains: apex-only `example.com`;
  `*.example.com` / leading-dot `.example.com` = subdomains ≥1 depth, no
  apex; `example.*` dot-bounded tail; `domain:*` = all; comma lists OR.
- `rules/mcp.ts` / `rules/agent.ts` — literal-prefix server/tool matching;
  exact agent names.
- `canonicalize.ts` — pi builtins map (bash→Bash, powershell→PowerShell,
  read/grep/find/ls→Read, edit→Edit, write→Write, web_fetch→WebFetch,
  web_search→WebSearch, subagent→Agent(input.agent)); MCP registry
  (mcp.json configs + adapter cache, both injectable; `buildDefaultMcpRegistry`
  reads real paths at runtime only, honoring PI_CODING_AGENT_DIR like the
  adapter's `getAgentDir`); gateway `mcp` dispatch in the adapter's own action
  order (tool → connect → describe → instructions → search → server →
  status), with server-scoped raw matching + short-form expansion +
  longest-prefix split + ambiguity guard mirroring
  `resolveServerFromToolName`. Unknown names fail safe to whole-tool `other`.
- `loader.ts` — pi rule loader (D3/D6/D7): 3 pi scopes, union,
  dedupe with per-rule multi-source provenance, issues warn+count, pi config
  keys parsed (merged local > project > user), all paths injectable; plus the
  FS0 zackify config reader moved verbatim from index.ts
  (`loadZackifyCompatConfig` — replaces FS0's hardcoded `loadConfig()` as the
  single config surface; behavior identical until FS2 rewires onto
  `loadRules()` and deletes it).
- `evaluator.ts` — canonicalize→safety(hook, default pass-through)→deny→ask→
  allow, first-match per action; returns `{action, matchedRule, source}`.
  NOT yet wired into index.ts's tool_call handler — FS1 is pure logic (charge:
  no TUI behavior change); FS2/FS3 compose it with modes + the single ask UX.
- Tests: 76 (was 7). Grammar/matcher/merge tables incl. all six backlog
  table cases, evaluator property tests (seeded-LCG permutations: deny
  dominance, ask>allow, first-match stability, determinism), loader fixtures
  (hermetic — injectable paths prove no real-path reads), legacy-reader
  precedence pins, factory smoke (stub pi + redirected HOME). FS1 modules
  95–100% line coverage (uncovered: runtime-only `buildDefaultMcpRegistry`
  + defensive tails).

## Judgment calls (research doc left open — flagged for orchestrator)

1. **MCP canonical name = `mcp__server__<raw tool name>`** (registry truth),
   NOT the research doc §7 shorthand (`mempalace_search` → `…__search`).
   Rationale: the same underlying tool must canonicalize identically on both
   surfaces (direct wire name AND gateway `{tool}`), else ask-cache keys and
   rules split. The registry inverts `formatToolName` exactly; the shorthand
   split survives only as fallback for unregistered names. The backlog's
   "gateway `{tool:"search"}`" case is satisfied three ways: unique raw name
   (`search`), explicit-server raw/short form (`{server:"mempalace",
   tool:"search"}` — expands to the server-prefixed raw when the raw name
   itself carries the prefix), and prefixed wire form. Real-world mempalace
   (raw = `mempalace_search`, wire = `mempalace_mempalace_search`) and
   research-model (raw = `search`, wire = `mempalace_search`) both verified.
2. **Read/Edit/Write cross-tool matrix** (artifact §3, Edit row):
   Read deny/ask also blocks Edit/Write on the path (incl. creation); Edit
   rules govern Edit AND Write; Edit allow also grants Read; bare Write rules
   valid, `Write(path)` specs rejected.
3. **WebFetch domains**: apex-only for plain domains, subdomain-wildcard for
   `*.`/leading-dot (the charge's `.example.com` form folded in), per the
   2026 artifact table (older "plain matches subdomains too" behavior
   deliberately not replicated).
4. **Gateway meta actions**: `connect`/`instructions`/`server`-list →
   `mcp__server`; `describe` resolves like a tool call; `search` without a
   server filter, server-less auth actions, and status → whole gateway tool
   (`mcp`, matched by bare `mcp` rules and deny-`*`).
5. **pi-user scope honors `PI_CODING_AGENT_DIR`** (adapter `getAgentDir`
   semantics). D6's literal `~/.pi/agent/permissions.json` is the default
   when unset; env override makes probes hermetic — the FS0 caveat fix.
6. **`/path` anchor semantics** follow the artifact: anchored at the source
   scope's anchor dir (pi-user → home; pi-project/local → cwd).

## Known limitations (documented, phase-2+)

- Allow rules: no bash wrapper stripping / compound piecewise approval
  (parking lot) — full command text matched. Ask and deny rules match inside
  chains and wrappers since #38 (README, "Match limits").
- No symlink dual-matching for path rules.
- Adapter prefix mode `"short"` approximated by the server-mode wire name
  (unused on this machine); `"none"` relies on unique-raw registration.
- A pi extension tool colliding by name with an MCP raw tool beyond the
  KNOWN_PI_TOOLS list could mis-canonicalize as MCP (the adapter's own
  BUILTIN_NAMES guard makes this near-impossible in practice).
- `mcpScript` canonicalizes whole-tool (`other`); its inner multi-calls are
  not decomposed (FS4+ if ever needed).

## FS2 handoff

- Build modes on `loadRules()` (loader.ts): `keys.defaultMode` is wired and
  merged (local > project > user); `keys.protectedPaths` /
  `children` / `persistTarget` (the latter since
  removed 2026-08-30 — D5 revision, see judgment calls) are parsed, typed
  and waiting. Delete `loadZackifyCompatConfig` + its index.ts call site and
  rewire the factory onto the scoped config loader.
- The evaluator is the decision oracle: FS2 composes its verdict with mode
  baselines (`deny > ask > mode baseline > allow`); FS3 replaces the safety
  hook default with the real floor and owns ask UX + persistence.
- `CanonicalTarget.spec` is display-ready for the ask dialog;
  `piTool` carries the wire name for labeling.
- Registry: build once at session start via `buildDefaultMcpRegistry(ctx.cwd)`
  and pass to `canonicalize` per call; rebuild on FS5 hot-reload.

## Deviations

- None functional. Additions beyond the charged stub list: `types.ts`,
  `rules/parse.ts` (parser home), `evaluator.ts` (charged), tests/fixtures/.
- `tests/stubs.test.ts` split: FS1 modules assert implemented-exports;
  FS3 stubs (safety/ask/persist) keep throw-markers.

---

# FS2+FS3 build notes (modes engine + ask UX — one release)

Date: 2026-08-28 (system clock) · Charge: `~/.pi/tmp/fs2-charge.md` ·
Decisions addendum: `~/.pi/tmp/fs23-decisions.md`

## What was built

- `modes.ts` — rewritten to the mode set (D1/D4): `default`,
  `acceptEdits`, `bypassPermissions`;
  `SHIFT_TAB_ORDER`; `normalizeMode`/`isValidMode`/`getModeMeta`.
  Deleted: plan mode, custom modes + `CustomModePolicy`, custom-mode
  enforcement helpers (network/write-roots/pattern machinery),
  `normalizeShiftTabOptions`, `buildModeDefinitions`. Kept exports
  `stringOrUndefined` / `stringArrayOrUndefined` (loader imports them).
- `safety.ts` — FS3 always-on floor implemented on `CanonicalTarget`:
  catastrophic patterns, critical `rm -rf` (verbatim zackify port, home
  injectable), protected-path reference in bash text (absolute + `~` form),
  and **read gating** — `family: "path"` targets (Read/Edit/Write, so
  read/grep/find/ls via Read canonicalization) blocked under protectedPaths.
  `DEFAULT_DANGEROUS/DEFAULT_CATASTROPHIC/DEFAULT_PROTECTED_PATHS` moved here
  from loader.ts (only consumer). `describeBashRisk` labels the ask dialog.
  Not overridable — `allowCatastrophic` died with the legacy reader.
- `ask.ts` — single 5-option dialog (`Allow now / Allow for this session /
  Allow in project directory / Allow in global directory / Deny`;
  esc → deny-once; D5 revised 2026-08-30 — see judgment call 3), `AskCache`
  (allow-only session set, keyed `matchedRule?.spec ?? target.spec`),
  headless fail-closed with the instructive reason (§F shape), scoped
  persistence with parse-validation and unpersistable-target warning.
- `persist.ts` — atomic (tmp+rename) `permissions.allow` append to
  `.pi/permissions.json` (scope "project", D5 revised 2026-08-30) or
  `<agentDir>/permissions.json` (scope "global", via the loader's own
  `getPiAgentDir()`); exact-string dedupe; sibling keys preserved.
- `loader.ts` — `loadZackifyCompatConfig` + `PermissionsConfig` /
  `PiSettingsConfig` / `ZackifyCompatPaths` / `readJson` deleted; nothing
  legacy remains.
- `index.ts` — rewritten factory. `tool_call` pipeline: canonicalize →
  safety floor → deny → ask → mode baseline → allow (matrix pinned in
  `tests/modes-matrix.test.ts`). `session_start` (re)loads rules via
  `loadRules({cwd})`, builds the registry once via
  `buildDefaultMcpRegistry(ctx.cwd)`, builds the floor, resolves mode
  (flags > `defaultMode` > D4 bypass), status bar. Lazy reload guard in
  `tool_call` for pre-session calls. Child baseline (`PI_SUBAGENT_CHILD=1`):
  no status/shortcut/command registrations, flags+defaultMode ignored,
  deny→block / ask→fail-closed with surface-to-parent reason / rest
  auto-allowed. `/permissions` + Shift+Tab kept
  (non-child).
- Tests: `tests/harness.ts` (hermetic factory harness — redirects HOME +
  `PI_CODING_AGENT_DIR`, **explicitly deletes `PI_SUBAGENT_CHILD`**: this
  builder process itself runs with it set), `modes-matrix.test.ts` (27),
  `ask.test.ts` (16), `safety.test.ts` (9), `persist.test.ts` (6),
  evaluator +1; modes/entrypoint/stubs updated; `legacy-loader.test.ts`
  deleted with the reader.

## Composition matrix (as tested)

| Mode               | deny | ask   | allow          | unmatched non-free |
|-------------------|------|-------|----------------|--------------------|
| bypass            | block | PROMPT | pass (moot)   | pass               |
| default           | block | prompt | pass          | prompt             |
| acceptEdits       | block | prompt | pass          | Edit/Write pass; else prompt |

Free set (all non-bypass baselines): Read-class + `todo` +
`ask_user_question` (decisions §B — prompting to approve a dialog is absurd
UX; Claude Code parity).

## Judgment calls beyond the decisions file

1. **Persisted path specs use the `//` fs-root anchor**
   (`Edit(//abs/path)`, `Read(//abs/path)`). Decisions §E said "Edit(path)"
   generically, but FS1 paths semantics anchor single-`/` patterns at each
   source scope's anchorDir (pi-local → cwd), so a plain absolute path would
   compile to `<cwd>/abs/path` and NOT re-match the approved target. `//` is
   the only form that deterministically re-matches. Write→Edit rewrite
   applied as decided.
2. **WebFetch without a hostname skips persistence** — no narrower rule than
   whole-tool `WebFetch` exists (would allow every fetch); warn + session
   allow applies.
3. **"Always" under a matched ask rule is session-honest** (decisions §E
   caveat, documented here as required): the persisted allow CANNOT override
   the ask rule across sessions (deny > ask > allow is global); the session
   cache honors the choice for the session. The user's ask rule is never
   edited/removed.
   REVISED 2026-08-30 (user decision — D5 revision): dialog persistence is
   scoped — "Allow in project directory" writes the committed
   `.pi/permissions.json`, "Allow in global directory" writes
   `<PI_CODING_AGENT_DIR|~/.pi/agent>/permissions.json`; the `persistTarget`
   config key and the "Deny for session" option were removed. The
   session-honesty property for a scoped persist under an ask rule is
   unchanged.
4. **`rm -rf /var/*` (globbed critical dir) is NOT floor-blocked** — the
   zackify port matches exact critical dirs only (`/var` yes, `/var/*` no).
   Faithful port; listed as a known limitation, not "fixed" silently.
   CLOSED by #18: see `docs/domain/safety-floor-bash-checks.md`.
5. **sudo-prefix detection only fires when the base rm patterns miss** (e.g.
   patterns that match only after stripping sudo); `sudo rm -rf /bin` is
   caught by the base pattern without the prefix. Verbatim port behavior.
6. **Session cache clears on mode change** (zackify `applyMode` parity) and
   on `session_start`.
7. **Ask dialog shows registry-truth MCP canonical names** (FS1 judgment
   call 1): the real-world mempalace direct tool prompts as
   `mcp__mempalace__mempalace_search` (raw name itself prefixed).

## Deviations

- None functional. Builder-side headless `-p` probes returned provider 500s
  (both attempts) — the FS0-documented builder-sandbox model-call
  limitation; harness-tab probes (orchestrator) are the accepted oracle.
  The exact probe commands are in the builder's final report.
- Test-count arithmetic vs. the "keep 76 green" bar: the FS1 rule-engine
  tests all remain green; `legacy-loader.test.ts` (2 tests) was deleted
  WITH the charged deletion of `loadZackifyCompatConfig` (tests of deleted
  code); modes/stubs/entrypoint updated as the decisions file prescribed.
  76 → 74 (deletion) → 136 (additions).

## FS4 handoff

- Child baseline already lives in `index.ts` (`isChild` branch): FS4 adds
  mode inheritance via `input.extensionBindings` (snapshot at spawn),
  `Agent(name)` spawn gating, per-agent `permissionMode` override, and the
  `subagentOnlyExtensions` recipe — the fail-closed ask reason already
  directs surface-to-parent.
- `keys.children` is parsed and waiting (unused).
- Rules reload per `session_start`; FS5 hot-reload should hook
  `reloadState` (also rebuilds the registry).
- Scoped persists append to the live rule set via `onPersist` — no restart
  needed for persisted rules within a session.

---

# FS4 build notes (pi-subagents enforcement — D8 inheritance)

Date: 2026-08-28 (system clock) · Charge: `~/.pi/tmp/fs4-charge.md`

## What was built

- `child.ts` (new) — the FS4 child-side machinery:
  - `readInheritedMode(env)`: decodes `PI_SUBAGENT_EXTENSION_BINDINGS` →
    `pi-permissions/1.mode`; any decode/validation failure → `undefined`
    (caller falls to the floor).
  - `resolveChildMode({agentName, cwd, children, inherited})`: the D8
    resolution chain — config `children.agentModes[agent]` > agent-definition
    frontmatter `permissionMode` > inherited snapshot > `bypassPermissions`
    floor. Identical function used parent-side (pre-injection) and
    child-side (post-decode) → idempotent double-resolution, and the
    override still applies when the parent session doesn't run this
    extension at all.
  - `frontmatterAgentMode` (removed in #23: `agentDefinition` in child.ts
    picks the file pi-subagents runs, git-root policy included; the lookup
    described here lives on in earlier-pins.ts, where it can only tighten):
    light agent-definition scan (project
    `.pi/agents`/`.agents` nearest-first walk up to home, then user
    `~/.agents` + `<agentDir>/agents`, then the shared npm-store
    pi-subagents `agents/` dir). Matches filename stem, frontmatter
    `name:`, or `aliases:`; invalid mode values ignored; the first
    MATCHING file terminates the scan (a project match without a mode
    shadows lower-precedence definitions — no leak); YAML-quoted values
    parse. Oracle findings both fixed (see tests). Approximates pi-subagents'
    `findConfiguredProjectRoot` nearest-root default policy (documented
    divergence: git-root policy mode not mirrored).
  - `childAskReason` / `childModeReason`: fail-close reasons that name the
    blocking rule or the inherited mode's label and direct the model to
    surface the request to the parent in its final result (phrase-stable
    with the FS2 test pins: "subagent sessions cannot prompt",
    "Surface this request to the parent session").
  - `injectModeBinding(input, mode)`: merges our namespace into
    `input.extensionBindings` of an ALLOWED `subagent` call — foreign
    namespaces preserved, our namespace always overwritten (the model
    cannot pre-grant itself a mode), never throws.
- `index.ts` — child baseline now mode-aware (was flat rules-on-bypass):
  `canonicalize → safety floor → deny → ask(fail-close) → allow → child-mode baseline` where the inherited mode's
  baseline applies VERBATIM and every prompt-decision fail-closes.
  Children read the binding + `PI_SUBAGENT_CHILD_AGENT` once at factory
  execution (snapshot; never live-tracked), resolve the mode at
  `session_start` (flags/`defaultMode` stay ignored). Parent side:
  `Agent(name)` targets flow the normal pipeline (deny blocks spawn,
  ask prompts — parent has UI), and every ALLOW exit calls
  `allowAgentSpawn()` which resolves the child's effective mode
  (overrides > parent's CURRENT mode) and injects it via
  `injectModeBinding`. Non-agent families never touch the input.
- `tests/harness.ts` — `env` option (saved/restored; the harness now
  default-deletes `PI_SUBAGENT_EXTENSION_BINDINGS` +
  `PI_SUBAGENT_CHILD_AGENT` for hermeticity — this builder process may
  itself be a child) + `writeAgentDef` helper (project `.pi/agents`).
- Tests: 168 = 136 prior + 32 new (`tests/fs4-child.test.ts` 16,
  `tests/fs4-agent-gating.test.ts` 16). Coverage: decode edge cases,
  precedence chain, agent-file matching, the mode × {bash, write,
  edit, mcp} child matrix (zero dialogs asserted on every path, UI and
  headless), ask-rule fail-close under every mode, allow-consult,
  per-agent overrides beating inheritance
  (config, frontmatter, both, none), deny-blocks-spawn, bare-`Agent`
  whole-tool semantics, injection hygiene (foreign ns preserved,
  self-grant overwritten, non-agent inputs untouched, blocked spawns
  carry no injection).

## Step-0 channel verdict (mechanism risk — probed BEFORE building)

**Validated channel: `input.extensionBindings` →
`PI_SUBAGENT_EXTENSION_BINDINGS`** (primary; no fallback needed).
Probe: `~/.pi/tmp/fs4-step0/` — drives pi-subagents' own
`buildPiArgs()` (imported from the installed package under jiti, the
same loader its async runner uses) with a perf-opted agent
(`extensions: []` + `subagentOnlyExtensions: [<probe-ext dir>]` +
`extensionBindings: {"pi-permissions/1": {"mode": "<mode>"}}`),
spawns the produced pi command with the production env pattern
(`{...process.env, ...env}`), and the probe extension writes its env at
factory execution. Result: child read
`PI_SUBAGENT_EXTENSION_BINDINGS={"pi-permissions/1":{"mode":"<mode>"}}`
at load time; `PI_SUBAGENT_CHILD=1`, `PI_SUBAGENT_CHILD_AGENT=worker`,
`PI_SUBAGENT_PARENT_SESSION` all present. The §3 recipe was proven in
the same probe (the `-e <dir>` form loads).
`omitExtensionBindingsEnv` findings: it strips STALE bindings (a) when
pi-subagents spawns the detached async RUNNER (the runner rebuilds
fresh bindings from the run config) and (b) for external-CLI agents —
neither touches normal pi-child spawns; the fresh binding is set after
the parent env spread at every pi-child spawn site (foreground
execution.ts, subagent-runner.ts, async-execution.ts — all statically
traced input→buildPiArgs→env).

## Judgment calls

1. **`permissionMode` frontmatter is OUR read, not pi-subagents'.**
   pi-subagents has no native `permissionMode` field (checked agents.ts
   frontmatter parsing + agentOverrides surface); unknown frontmatter
   keys are inert to it. We parse the key ourselves from the same
   definition dirs it discovers agents in. Config key
   `children.agentModes` (in `permissions.json` pi scopes) is an
   additional override surface ABOVE frontmatter (operator pin beats
   agent author), settled as: config > frontmatter > snapshot > floor.
2. **Child-side override re-resolution** (same resolver as parent):
   idempotent when the parent already resolved, and the only path to an
   override when the parent lacks this extension (e.g. live profile
   pre-FS6 spawning a worker from this monorepo — children still load
   pi-permissions via `subagentOnlyExtensions`).
3. (Removed with the investigation mode, #21.)
4. **pi-claude-sandbox wrap NOT added to the monorepo overrides.**
   Charge said "optionally … do NOT block". The one-liner is documented
   below, but adding it unverified risks bricking daily worker/oracle
   spawns (extension-handler ORDER between two tool_call hooks —
   wrap-then-evaluate vs evaluate-then-wrap — is not verifiable from
   the builder pane). Orchestrator can add it after one live check.
5. **Allow rules are consulted in children** (matrix verbatim:
   default/acceptEdits children honor allow). The FS2 floor behavior (allow moot in
   bypass) is unchanged.
6. **Bare `Agent` deny = whole-tool** (FS1 semantics pinned by test):
   denies every spawn; `Agent(name)` denies the named agent only.

## subagentOnlyExtensions recipe (§3) + monorepo `.pi/settings.json`

For perf-opted children (`extensions: []`), the sanctioned mechanism is
the agent override pair (verified: override strings flow verbatim to
`-e` args; dir form loads via the manifest string array):

```json
{
  "subagents": {
    "agentOverrides": {
      "worker": {
        "extensions": [],
        "subagentOnlyExtensions": [
          "/Users/reevonr/Documents/projects/personal/pi-extensions/pi-permissions"
        ]
      }
    }
  }
}
```

Applied to BOTH `worker` and `oracle` in the monorepo `.pi/settings.json`
(the only change outside `pi-permissions/`, per charge). Child spawn
becomes `pi --no-extensions -e <subagent-prompt-runtime.ts> -e
<pi-permissions dir> …` — runtime extension + permission engine only.
Interim state until FS6: the LIVE profiles' parents don't load
pi-permissions, so children get the rules-on-bypass floor + per-agent
overrides (no parent snapshot); probe parents (via `-e`) get full
inheritance. Optional sandbox wrap (after a live ordering check):
append `/Users/reevonr/.pi/agent/git/github.com/javapacr/pi-claude-sandbox`
to the same array — handler-order caveat in judgment call 4.

## Known limitations (FS4 scope)

- **workflowScript children get no injection** (superseded by #23, see spawn.ts): `runs.run` spawns don't
  pass through the `subagent` tool call our hook sees; workflow authors
  can pass `extensionBindings` explicitly per spawn (pi-subagents API
  supports it). Documented; parking lot if it matters.
- **No live mode tracking** (D8 ships snapshot-at-spawn; parking lot).
- Frontmatter scan approximates pi-subagents' project-root resolution
  (nearest-wins default mirrored; `git-root` policy mode not). Superseded by
  #23: `projectRoot` in child.ts mirrors both.
- Built-in agent dir scan relies on the shared npm-store layout
  (`<agentDir>/npm/node_modules/pi-subagents/agents`); a
  differently-installed pi-subagents just means no builtin override.

## FS5/FS6 hooks

- `reloadState` already re-reads `keys.children` (agentModes hot-reload
  lands free with FS5's watcher); the CHILD mode snapshot stays fixed
  per process (by design).
- FS6 rollout: install replaces the absolute dev-tree path in the
  monorepo settings with the git-install ref; the probe profile
  (`packages: []`) keeps working via `-e`.

---

# FS5 build notes (hot-reload + diagnostics + Shift+Tab fix)

Date: 2026-08-28 (system clock) · Charge: `~/.pi/tmp/fs5-charge.md`

## What was built

- **Mission 1 — shortcut fix.** `ctrl+shift+m` replaces `shift+tab` for mode
  cycling. Scout verdict (pi 0.84.3 bundle, `dist/core/extensions/runner.js`):
  builtin `shift+tab` = `app.thinking.cycle` and sits on
  `RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS` (17 actions) — extension
  registrations for reserved keys are DROPPED at resolution with the startup
  warning FS4 observed. There is no override/replace flag on
  `registerShortcut` (`{description, handler}` only). `ctrl+shift+m` verified
  free across the entire builtin keymap (app + TUI maps; modifier order
  insensitive). Shift+tab registration dropped entirely — option (c) was
  rejected: a reserved-list registration is never "harmless", it just keeps
  printing the warning. Key pinned by `tests/entrypoint.test.ts` (registered
  AND shift+tab absent); picker title carries the hint.
- **`watch.ts` (new)** — `ConfigWatcher` + `watchedConfigFiles()`.
  Design: watches parent DIRECTORIES of all 9 inputs (6 rule scopes + 3 MCP
  registry files), not the files — survives tmp+rename atomic writes, sees
  creates/deletes uniformly, one non-recursive watcher per dir, events
  filtered by watched basenames. Events only set a dirty flag; the reload
  itself is lazy on the next `tool_call` (no debounce timers — event storms
  coalesce into one boolean; mid-write invalid JSON is usually gone by the
  next call, and the loader treats unparsable as absent-scope anyway).
  Missing directories fall back to their NEAREST EXISTING ANCESTOR, filtered
  on the missing dir's own basename (creation); every dirty reload re-syncs,
  so the real dir watcher opens right after creation. Watcher errors close +
  set dirty (a dying watcher never goes silent) and re-open on next sync.
  `session_shutdown` stops everything. Children never start watchers
  (per-spawn processes read fresh state at startup; mode snapshot fixed).
- **`diagnostics.ts` (new)** — pure renderers: mode section (+ origin), rules
  grouped by primary source with `(+N more source)` provenance, issues with
  file+message+count, children policy (agentModes overrides, inheritance
  channel state, floor, ask degradation), hot-reload state, and `renderAll`.
  `rulesStatusText()` = `π <a>a·<d>d·<q>q` (+ ` ⚠<n>`).
- **`index.ts`** — watcher wired at `session_start` (non-child); `tool_call`
  checks dirty FIRST (before canonicalize): reload rules + registry +
  config keys, **clear the session ask-cache**, re-sync watchers, refresh
  status. `modeOrigin` tracking (flag / config / hard-default / shortcut /
  picker) surfaced in diagnostics. `/permissions` picker: modes stay
  primary, `🩺 Diagnostics` trails; diagnostics = paged `ui.select`
  navigation (esc = back/out). Status bar: new `permissions-rules` slot
  written BEFORE the `permissions` slot (existing `statuses.at(-1)`
  assertions keep meaning the mode text). Factory signature gained an
  optional `deps` param (`{watchFn}`) — pi passes nothing, tests inject.
- **Tests** 170 → 203: 8 watcher units (incl. the arity pin + ancestor
  fallback + merge + error/stop lifecycle), 12 factory hot-reload tests
  (bare-boot deny-add, remove-free, invalid JSON, delete, appearing local
  file, cache clear, registry rebuild, status counts, late-dir re-sync,
  child snapshot, shutdown cleanup), 13 diagnostics tests (pure renders +
  factory picker/navigation/origin). Harness: `fakeWatch` option
  (kernel-faithful event firing), `write()` helper, `permissionsCommand(hasUI)`,
  `dispose()` now fires `session_shutdown` (watcher cleanup — also fixes a
  watcher leak between tests).

## Judgment calls

1. **Session cache clears on watcher-triggered reload (charge-recommended
   yes).** Subtlety documented: the evaluator runs before the ask cache is
   consulted, so most stale-cache paths self-heal (a removed ask rule keys
   future prompts on target.spec, not the old rule key). The clear closes
   the same-spec-still-matching edge and matches `applyMode`/`session_start`
   behavior (predictable: any config change = fresh approvals).
2. **Diagnostics display = paged `ui.select`, not `ui.custom`/`setWidget`.**
   `ui.custom` requires constructing pi-tui Components — a pi-tui VALUE
   import, violating the FS0 runtime-import discipline (import-type-only +
   node builtins). `setWidget` persists until cleared (no dismissal flow).
   Paged select is pure strings, esc-dismissible, works in TUI + RPC, and
   hermetically testable with the existing stub. Mode-picker stays primary
   (modes first); Diagnostics is the trailing option — the FS2 picker test
   (exact label strings) passes unchanged.
3. **Directory watching + ancestor fallback rather than file watching.**
   File-level FSWatchers die on the rename of every atomic write and can't
   see appearing files. The fallback covers the charge's bare scenarios
   (`.pi/` created by the first "Always" persist, or a seeded
   `permissions.json` written into a bare probe dir) without watching all of
   cwd: ancestor handles fire ONLY on the missing dir's own basename, so
   unrelated cwd writes never trigger reloads/cache clears.
4. **MCP registry rebuild comes free**: `reloadState()` always rebuilds the
   registry, so `mcp.json` / `mcp-cache.json` changes need no separate path
   (FS1 handoff note satisfied).
5. **Rule counts as a separate status slot** (`permissions-rules`), not
   appended to the mode text: existing status assertions (10+ across suites)
   pin the mode text exactly; a separate key also lets each concern refresh
   independently. Format documented in README.

## Two real bugs found by the FS5 test build (fixed)

1. **WatchListener arity trap**: node calls fs.watch listeners as
   `(eventType, filename)`; the original single-arg adapter bound `filename`
   to `"rename"`/`"change"` — basename filtering would reject everything, so
   hot-reload would have been SILENTLY BROKEN on real machines. Found via
   the fake-watch unit tests; pinned by "listener arity" test.
2. **Builder-sandbox EMFILE**: every real `fs.watch` in the builder sandbox
   fails with EMFILE. My first factory tests used real fs.watch and PASSED —
   via the error→dirty→reload-every-call path, masking both the arity bug
   and any real regression. Consequence: all factory hot-reload tests drive
   a FAKE watch fn (deterministic, kernel-faithful events); real-watch
   behavior is the orchestrator's harness-tab probe (outside this sandbox).

## Deviations

- Factory signature: `permissionExtension(pi, deps = {})` — second param is
  pi-invisible (pi calls factories with one arg); tests use it to inject
  `watchFn`. No other surface change.
- No charge-item deviations. Status-bar format (`π Na·Nd·Nq ⚠N`), the
  picker-trailing diagnostics entry, and the paged-select presentation are
  documented calls within granted latitude.

## FS6 handoff

- Live probes owed by the orchestrator harness tab (outside builder sandbox):
  mid-session rule edit honored next call (real fs.watch path), the
  diagnostics view in a real TUI, `ctrl+shift+m` cycling by hand (FS2's
  Shift+Tab residual is resolved by the rebind — verify once), and the
  startup banner showing NO shortcut-conflict warning.
- `watchedConfigFiles()` is the single source of watched inputs — if FS6
  adds config files (protectedPaths migration), extend there.
- EMFILE note for the probe: the harness tab runs unsandboxed, so real
  watchers work there; if a probe profile ever runs under a sandbox, expect
  the error-dirty fallback to make hot-reload still-pass-but-noisy.

---

# FS6 build notes (rollout PREPARATION — repo-side only)

Date: 2026-08-28 (system clock) · Charge: `~/.pi/tmp/fs6-charge.md` · Execution
(push/install/retire/hygiene) DEFERRED BY USER — this FS prepared everything, applied
nothing outside this repo.

## What was prepared

- **README.md** — full user-facing rewrite (the seed README was a stub): modes +
  composition matrix + ctrl+shift+m story, complete rule-grammar spec table, path-anchor
  table, Read/Edit/Write matrix, MCP canonical form, pi-scope config + pi keys (incl.
  protectedPaths **replace** semantics), ask UX incl. session-honest "Always under ask"
  caveat + headless fail-close, child policy (D8 chain + recipe + exact fail-close
  string), status slots / hot-reload / diagnostics, safety floor (defaults listed,
  known limitations), install ×2, dev. Every behavioral claim traced to source read this
  session (index/modes/ask/safety/loader/watch/diagnostics/child).
- **probes/acceptance.md** — the consolidated FS6 battery (script of record; fs4-style):
  startup evidence (incl. the no-shortcut-warning pin), bypass+deny, ask-once-per-rule +
  session cache, MCP one-rule-both-surfaces (deny precedes execution → lazy mempalace
  never connects), persistence format (`Edit(//abs)`), hot-reload add/remove + count
  ticks, diagnostics sections, child deny probe, optional headless spot-check. Setup/
  teardown scripted in **probes/acceptance.sh** (seed/teardown/status; refuses to clobber
  existing seeds). Predicted startup counts `π 53a·13d·1q ⚠1` documented with the
  drift caveat (relative-shape assertion).
- **proposes/hygiene.md** — H1 dead `mcp__plugin_context7…` rules (diff + the HARDLINK
  trap: same inode 23013846 across `~/.config/claude` ↔ `~/.claude`; in-place-write
  recipe; Claude-Code-side liveness caveat); H2 `planModeAllowedTools` located in
  `~/.pi/agent/extensions/permissions.json`, unused, whole-file deletion AT retirement
  (timing-coupled: zackify live-reads protectedPaths until then); H3 protectedPaths
  **no-op verdict** (orchestrator Option A, intercom 2026-08-28: defaults 15 ⊇ live 13
  [+ ~/.ssh, ~/.aws]; config replaces; migrating would REDUCE protection) + watch.ts
  cross-check (pi-user scope already watched) + profile-auth parking-lot note; H4
  probe-dir credential checklist (auth.json = 3 live providers; auth.kimi-only.json
  backup; whole-dir `rm -rf` at probe-profile retirement).
- **proposes/rollout.md** — the orchestrator command sequence: preconditions → push
  (dual-account workarounds) → acceptance GATE → install ×2 (auto-add note; store path)
  → retire zackify+bridge SAME SITTING (order rationale: interim double-load =
  double-prompt bug, not a checkpoint) → hygiene table + monorepo `.pi/settings.json`
  dev-tree→git-store path diff → post-install live spot-check → probe retirement.
  Includes the **AGENTS.md registry-row draft** + concurrent-edit suggestions
  (zackify npm-list drop, bridge-row retire note, cleanup-list additions).
- **package.json** — description rewritten user-facing (was FS0-history), keywords +
  `claude-code`. Name/version/repository already matched sibling convention (verified
  against pi-tool-prompt/pi-mempalace/pi-env-loader/pi-handoff: https form, `0.1.0`).

## Judgment calls / decisions

1. **protectedPaths migration → no-op** (orchestrator-approved Option A over intercom;
   rationale on record in proposes/hygiene.md H3). The charge's presumed "convert +
   propose target file" was executed as a verified no-op with evidence — the alternative
   (13-entry migration) would have silently dropped `~/.ssh`/`~/.aws`.
2. **Glob support verified absent** (orchestrator's parking-lot question): safety.ts
   bash-text matching = `includes()`, path matching = exact/prefix after `~/` expansion →
   a `~/.pi/*/auth.json` default would be inert; the profile-auth fix is a CODE change.
   Recorded in H3 + here; **orchestrator to copy the parking-lot line into
   `docs/pi-permissions-backlog.md`** (builder may not edit monorepo docs per charge).
3. **MCP probe design**: deny-probes only (blocked calls never reach the lazy server);
   probe mcp.json = verbatim mempalace static entry from `~/.pi/personal/mcp.json`;
   adapter loaded via `-e ~/.pi/agent/npm/node_modules/pi-subagents`-style path so BOTH
   surfaces exist in the probe session.
4. **acceptance.sh scope**: setup/teardown/status only — the battery's core is
   interactive-TUI evidence (protocol: JSONL grep is not an oracle), which cannot be
   scripted honestly. The sh refuses to clobber existing seed files.
5. **Counts assertions are relative** — the live global rules file (53a·11d·1q today,
ask = exactly `Bash(git push *)`, verified) can drift between now and execution. The
seeded ask dedupes against the identical global ask rule, so the startup delta is
**+2d +0q +⚠1** while that identity holds (+1q only if the global ask spec differs).
Fresh-context reviewer F1 corrected an earlier +1q here (its loader-validated audit
also confirmed every predicted grep string; findings F1–F8 all applied as one-liners).

## Deviations

- None functional; no code paths touched (203 tests untouched — docs/proposals only,
  plus package.json metadata). Per charge, nothing outside `pi-permissions/` was edited;
  monorepo-level artifacts (backlog parking-lot line, AGENTS.md row, `.pi/settings.json`
  swap) are PROPOSED in proposes/ for the orchestrator to apply.

## Handoff to execution (user-signal-gated)

`proposes/rollout.md` is the runbook. Gating order matters: probes pre-install, install +
retire in one sitting, hygiene after retirement, probe-dir cleanup last.

---

# FS6 appendix — multi-agent review (2026-08-28)

Five fresh-context reviews commissioned by the user post-FS6-prep (architect, security,
performance, tester, devils-advocate); raw reports in `~/.pi/tmp/fs6-reviews/`; the
synthesized, builder-verified register lives at **`proposes/review-findings.md`** (R1–R10).
Headline: engine SHIPs (perf: SHIP outright, worst hot-path 14µs/call measured); the
**rollout plan had one P0 (R1: sandbox wrap-order silently kills every bash rule —
`pi install` appends us AFTER pi-claude-sandbox, whose mutation our anchored regexes then
never match)** — mitigated entirely in the docs lane: rollout §4.5 mandatory reorder +
acceptance probes I2 (floor) / I3 (wrap-order, both orders) + live spot-check additions +
rollback line. Second P0 (R2: floor textual evasion — `$HOME` indirection, long-flag
`rm --recursive --force`, `//etc` variants — zackify-parity, sole-layer tomorrow) plus
R3–R6 need small CODE fixes → orchestrator/user decision (freeze); the register ends with
a recommended push gate. Builder re-verified every P0/P1 claim against source before
triage (runner dispatch order, packages indices, wrap site, safety.ts patterns, child
branch exits, gateway fallback — all confirmed). Cleared by review: D4 parity, H3 no-op,
status slots, before_agent_start coexistence, evaluator/ask/watch soundness.

---

# R-window build notes (review fixes, pre-push — charge ~/.pi/tmp/fs7-charge.md)

Date: 2026-08-28 · Bounded window per orchestrator triage of the 5-angle review;
rollout execution still user-deferred. Commits: `02b0853` (R2+R7+R8), `0d137f9`
(R6), `74a3100` (R4), `5c11f3c` (R3). Tests 203 → **218**; typecheck clean.

## R2+R7 (floor hardening + adversarial table) — safety.ts
- `expandShellVars(command, home)`: static expansion of `$HOME`/`${HOME}`/`$USER`
  (`basename(home)`), applied once at the top of the floor's bash branch —
  env-indirection can no longer hide a protected path or a critical rm target.
- `checkCriticalRmRf(command, home, cwd?)`: runs the pattern set against the raw
  text AND a `--recursive`/`--force` → `-r`/`-f` normalized variant (long-flag
  spellings); `resolveAbsoluteShellTarget` now `resolve()`s absolute targets
  (`//etc`, `/etc/../etc` normalize) and resolves cwd-relative targets when cwd
  is known (`rm -rf ../../../../..` reaching a critical dir blocks; project-local
  relatives stay free). sudo-prefix recursion preserved.
- Adversarial table (R7): every review-found form pinned as a DECISION — closed
  (env indirection, long flags, normalization forms, relative-upward, straight
  forms) AND open (command substitution `$(...)`; `..`-segments inside expanded
  path-like text — `cat $USER/../u/.ssh` has no literal protected substring).
  The open pins exist so an accidental matcher change shows up as a test diff.
- Deviation from the review's minimal fix: also closed cwd-relative critical
  deletes (listed by both security + tester as a 4th form; falls under the
  charge's "path resolution before matching" + "further forms" latitude).

## R8 (profile-auth defaults) — safety.ts
- `~/.pi/personal/auth.json` + `~/.pi/work/auth.json` appended to
  `DEFAULT_PROTECTED_PATHS` (17 entries). Matcher handles explicit entries
  natively (verified by tests incl. read-gating); NO glob machinery added.
- Docs synced: README defaults/limitations, hygiene.md H3 (17-set math, R8
  note + the parking-lot sync line for the orchestrator's backlog copy).

## R6 (unparsable-JSON issue) — loader.ts
- `readScope` splits ENOENT (absent — normal) from unreadable/unparsable
  (→ counted `RuleIssue` with file + message "…were NOT loaded"); other scopes
  load unaffected; flows into the existing ⚠N status + 🩺 Invalid-specs
  surface. Corrupt file still lists as a source (0 rules + its issue).
- Tests: loader fixture `corrupt-scope.json` (rules drop, issue counted, others
  load) + the fs5 factory invalid-JSON test extended to assert the ⚠ appears.

## R4 (gateway fallback + persist refusal) — canonicalize.ts / ask.ts / types.ts
- Gateway `tool`/`describe` with a bare name the registry cannot resolve for a
  KNOWN server → `mcp__S` (family mcp) + `unresolved: true` marker (new optional
  CanonicalTarget field) — server deny/ask rules now apply; unknown server
  stays whole-tool `mcp` (nothing to attribute to).
- `persistableSpec` refuses `spec === "mcp"` and `unresolved === true` — no
  blanket whole-gateway or fallback-server "Always" persists (session allow
  still applies; the existing unpersistable warning shows).

## R3 (grandchild propagation) — index.ts
- `allowAgentSpawn(input, target, cwd, inherited = mode)` — children call it
  with `childMode` at every child-branch ALLOW exit (allow-rule, bypass,
  acceptEdits edit/write, free-target); deny/ask/fail-close
  exits never inject. Grandchildren now inherit through the chain with the
  same override resolution (agentModes/frontmatter beat the child's mode);
  model-written self-grants are overwritten child-side exactly like parent-side.
- Tests: bypass-child spawn injects childMode; default-child + Agent-allow
  injects the agentModes override and clobbers a model self-grant while
  preserving foreign namespaces; acceptEdits-child spawn fail-closes with no
  injection.

## Process note (self-caught)
The R3 commit initially landed with a typecheck failure masked by a
`npm run typecheck | tail -1` pipe in my own verification chain (pipe exit code
swallowed tsc's failure; tests were green). Caught one command later, fixed,
amended (`5c11f3c`), and subsequent verification runs check tsc's exit status
directly. Earlier window commits re-verified clean (silent tsc = pass).

## Parking-lot sync line for the orchestrator (backlog copy)
"profile-auth floor gap CLOSED 2026-08-28 (R8, explicit defaults; review register
R2/R8 at proposes/review-findings.md). REMAINING parked: glob support in
protected-path matching; command-substitution/`..`-in-text normalization (both
pinned OPEN in tests/safety.test.ts); R5 config-self-modification protection =
accepted follow-up (post-rollout design decision, parity-with-today noted)."

`..` in bash text was CLOSED by #18: see `docs/domain/safety-floor-bash-checks.md`.
The commands inside a substitution are read too; its output stays unknown.
R5 config self-modification protection was done by #40: see `docs/domain/permission-self-edits.md`.

## Investigation mode removed (#21)

The fourth mode, its injected framing (and the `before_agent_start` / `turn_start`
handlers that delivered it), its read-only bash safelist key and
`EvaluateOptions.ignoreAllow` are gone; the mode set is `default`, `acceptEdits`,
`bypassPermissions`. Earlier sections were edited to match, so test counts quoted
in them predate the removal.

Kept for later context injection: pi-core (0.84.4) consumes `before_agent_start`
custom messages only in `AgentSession.prompt()`. pi-intercom idle delivery goes
through `sendCustomMessage(..., {triggerTurn:true})` and never emits the event;
`turn_start` (turnIndex 0) with `pi.sendMessage` reaches those turns.

# #23 build notes (tasks, chain and workflow spawns)

- Reproduced live on pi-subagents 0.91.0, pi 1.12.0: with a bypass parent, an agent pinned to
  `default` and one denied by `Agent(name)` both ran bash through `tasks` and `subagent_workflow`.
- Two assumptions had gone stale: pi-subagents no longer sets `PI_SUBAGENT_CHILD_AGENT`, and
  `tasks` now runs as a workflow whose children start through `subagent_launch`.
- Why the environment and not a binding: a script can overwrite `extensionBindings` per child, and
  pi-subagents throws when a workflow with a binding resumes a child. The background runner copies
  `process.env`, minus the bindings variable.
- `upstream` in the policy exists because a runner process can host several children: a child
  publishes its own mode for its children, and a sibling loading later must not inherit that.
- The agent's name is read in `before_agent_start` from `systemPromptOptions`, append part first:
  in append mode `customPrompt` is the project's SYSTEM.md.
- Live check on the first version (92e56a9; PR #31's proof comments hold the later runs): `tasks` and `subagent_workflow` children pinned to `default` were blocked
  (also with a bypass binding forged by the script), the `Agent(name)`-denied and the foreground child did
  not start, and unpinned children ran.
- `agentModes` and `spawnedModes` are separate in the policy: the first is config; the second holds the resolved
  mode of every agent this session itself started, pinned or not, and can only tighten what the child finds for
  itself. Merging them, recording pinned agents only, or passing records on to grandchildren each let a child
  run looser than its parent's view. Records are looked up again at every publish, so edited agent files count.
- The binding of a `subagent` call also carries the resolved mode of each agent it names (`agents`), as an
  upper bound. pi-subagents keeps it for a resume, also after a restart or `/new`, when no record is left.
- A `tasks`, `chain` or `subagent_launch` call is judged twice: the call itself, exactly as before #23, and each
  agent it starts, against `Agent` deny and ask rules only. Judging it by agent alone let allow rules and
  session approvals for an agent skip prompts that were there before.
- Known limit (#35): an approved `tasks` call that dies before its launches leaves its approvals until the next
  mode change or a reload that changes a deny or ask rule; a later workflow child with the same agent and task text then skips an `Agent` ask rule.
- Agent files are read once per tool call (`lookups`). The cache is emptied after a dialog closes: a file tightened
  while the prompt was open must count for the start, as it did before the cache.
- pi-subagents' own agents folder comes from the package that registered the `subagent` tool, so an alias resolves in
  any install. Only the starting session looks there. A child that also did would find an unpinned file of its name in
  a worktree and lose a looser mode its parent recorded.
- Sessions sharing one process register what they publish on `globalThis`, so a foreground child that ends can hand
  the variable back to the latest session still running, its parent's later changes included. Children in a runner
  process don't: a sibling loading later needs the `upstream` of whatever was published.
