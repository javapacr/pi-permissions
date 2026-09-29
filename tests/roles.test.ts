/**
 * Role engine (intent I1–I12): presets, config override, narrowing, launch
 * command building, and the extension-level gates (tool allowlist applied at
 * session_start, skills filter, input gate, agents gate, SKILL.md read gate,
 * mode carrier, empty-conversation in-place switch, launch-mode rejection).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUILT_IN_ROLES,
  MODE_CARRIER_TYPE,
  buildLaunchCommand,
  expandAllowlist,
  hasModelTurns,
  matchesAllowlist,
  narrowList,
  parseAgentsFlag,
  resolveRolePreset,
  transcriptForSummary,
} from "../roles.ts";
import { boot } from "./harness.ts";

const ALL_TOOLS = [
  "read", "grep", "find", "ls", "write", "edit", "bash", "bash_bg", "todo", "ask_user_question",
  "intercom", "open_session", "subagent", "subagents_enable", "agent_bg", "web_search",
  "mempalace-personal_mempalace_search", "plan_save",
];

// ── pure helpers ───────────────────────────────────────────────────────────

test("ROLES: allowlist matching supports exact, * and prefix*", () => {
  assert.ok(matchesAllowlist("read", ["read"]));
  assert.ok(matchesAllowlist("anything", ["*"]));
  assert.ok(matchesAllowlist("mempalace-personal_x", ["mempalace*"]));
  assert.ok(!matchesAllowlist("bash", ["read", "web_*"]));
  assert.deepEqual(expandAllowlist(["read", "web_*"], ["read", "bash", "web_search", "web_fetch"]), ["read", "web_search", "web_fetch"]);
});

test("ROLES: narrowing never widens the preset (D17)", () => {
  const r = narrowList(["read", "grep", "mempalace*"], ["read", "bash", "mempalace-x"]);
  assert.deepEqual(r.list, ["read", "mempalace-x"]);
  assert.deepEqual(r.rejected, ["bash"]);
  assert.deepEqual(narrowList(["a"], undefined).list, ["a"]);
});

test("ROLES: config roles.<id> replaces per list; empty list honored; team-lead never launchable", () => {
  const p = resolveRolePreset("ideation", { ideation: { skills: ["grilling"], agents: [] } });
  assert.deepEqual(p.skills, ["grilling"]);
  assert.deepEqual(p.agents, []);
  assert.deepEqual(p.tools, BUILT_IN_ROLES.ideation.tools, "unset list keeps default");
  const tl = resolveRolePreset("team-lead", { "team-lead": { launchModes: ["default", "team-lead"] } });
  assert.deepEqual(tl.launchModes, ["default"]);
});

test("ROLES: built-in presets match the intent (I2/I3/I5/I10)", () => {
  const i = BUILT_IN_ROLES.ideation;
  for (const t of ["edit", "write", "bash", "bash_bg"]) assert.ok(!matchesAllowlist(t, i.tools), `ideation drops ${t}`);
  assert.ok(matchesAllowlist("subagent", i.tools));
  assert.deepEqual(i.prompts, []);
  assert.ok(i.agents.includes("researcher") && !i.agents.includes("coder") && !i.agents.includes("worker"));
  const tl = BUILT_IN_ROLES["team-lead"];
  for (const t of ["subagent", "subagents_enable", "agent_bg", "bg_wait", "bash_bg"]) assert.ok(!matchesAllowlist(t, tl.tools), `team-lead drops ${t}`);
  for (const t of ["write", "edit", "bash", "intercom", "open_session"]) assert.ok(matchesAllowlist(t, tl.tools), `team-lead keeps ${t}`);
  assert.deepEqual(tl.agents, []);
  assert.deepEqual(tl.skills, ["pi-intercom", "herdr", "isolate", "dispatch-patterns", "grilling"]);
  assert.ok(!tl.launchModes.includes("bypassPermissions") && !tl.launchModes.includes("team-lead"));
});

test("ROLES: launch command carries native restriction flags (I12, D12)", () => {
  const cmd = buildLaunchCommand({
    mode: "ideation",
    name: "ideation-x",
    tools: ["read", "grep"],
    skillPaths: ["/s/grilling/SKILL.md"],
    promptPaths: [],
    agents: ["researcher", "scout"],
    agentDir: "/Users/me/.pi/personal",
    extensionPaths: ["/ext/index.ts"],
    briefFile: "/tmp/brief file.md",
  });
  assert.equal(
    cmd,
    "PI_CODING_AGENT_DIR=/Users/me/.pi/personal pi -e /ext/index.ts --name ideation-x --permission-mode ideation " +
      "--tools read,grep --no-skills --skill /s/grilling/SKILL.md --no-prompt-templates " +
      "--permission-agents researcher,scout '@/tmp/brief file.md'",
  );
  assert.match(buildLaunchCommand({ mode: "default", agents: [] }), /--permission-agents -$/);
  assert.equal(buildLaunchCommand({ mode: "default" }), "pi --permission-mode default");
});

test("ROLES: --permission-agents parsing (`-` = none)", () => {
  assert.deepEqual(parseAgentsFlag("a, b"), ["a", "b"]);
  assert.deepEqual(parseAgentsFlag("-"), []);
  assert.equal(parseAgentsFlag(""), undefined);
});

test("ROLES: transcript + model-turn detection for the team-lead summary", () => {
  const entries = [
    { type: "message", message: { role: "user", content: "plan the thing" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "toolCall" }] } },
    { type: "custom", customType: "x" },
  ];
  assert.ok(hasModelTurns(entries));
  assert.ok(!hasModelTurns(entries.slice(0, 1)));
  assert.equal(transcriptForSummary(entries), "### user\nplan the thing\n\n### assistant\nok");
});

// ── extension-level ────────────────────────────────────────────────────────

test("ROLES: --permission-mode ideation applies the tool allowlist at session_start (first system message)", async () => {
  const h = boot({ flags: { "permission-mode": "ideation" }, tools: ALL_TOOLS });
  try {
    await h.sessionStart();
    const active = h.activeTools();
    for (const t of ["write", "edit", "bash", "bash_bg", "intercom", "open_session", "agent_bg"]) assert.ok(!active.includes(t), `${t} inactive`);
    for (const t of ["read", "subagent", "web_search", "mempalace-personal_mempalace_search"]) assert.ok(active.includes(t), `${t} active`);
    // defense in depth: a hidden tool call is blocked
    const r = await h.toolCall("bash", { command: "ls" });
    assert.equal(r?.block, true);
    assert.match(r.reason, /not available in Ideation mode/);
    // first turn gets the framing once
    const first = await h.beforeAgentStart({});
    assert.match(first?.message?.content ?? "", /IDEATION MODE/);
    assert.equal(await h.beforeAgentStart({}), undefined);
  } finally {
    h.dispose();
  }
});

test("ROLES: ideation skills filter + /skill: and prompt-template input gate + SKILL.md read gate", async () => {
  const h = boot({
    flags: { "permission-mode": "ideation" },
    tools: ALL_TOOLS,
    commands: [{ name: "sync-forks", source: "prompt", sourceInfo: { path: "/p/sync-forks.md" } }],
  });
  try {
    await h.sessionStart();
    const options = {
      skills: [
        { name: "grilling", filePath: "/sk/grilling/SKILL.md" },
        { name: "build-work", filePath: "/sk/build-work/SKILL.md" },
      ],
    };
    await h.beforeAgentStart({ systemPromptOptions: options });
    assert.deepEqual(options.skills.map((s) => s.name), ["grilling"]);

    assert.deepEqual(await h.input("/skill:build-work go"), { action: "handled" });
    assert.equal(await h.input("/skill:grilling"), undefined);
    assert.deepEqual(await h.input("/sync-forks"), { action: "handled" });
    assert.equal(await h.input("hello"), undefined);

    const blocked = await h.toolCall("read", { path: "/sk/build-work/SKILL.md" });
    assert.equal(blocked?.block, true);
    assert.match(blocked.reason, /Skill "build-work"/);
    assert.equal(await h.toolCall("read", { path: "/sk/grilling/SKILL.md" }), undefined);
  } finally {
    h.dispose();
  }
});

test("ROLES: ideation agents gate — advisory allowed, coder denied (I5)", async () => {
  const h = boot({ flags: { "permission-mode": "ideation" }, tools: ALL_TOOLS });
  try {
    await h.sessionStart();
    const denied = await h.toolCall("subagent", { agent: "coder", task: "x" });
    assert.equal(denied?.block, true);
    assert.match(denied.reason, /Subagent "coder" is not allowed/);
    const allowed = await h.toolCall("subagent", { agent: "researcher", task: "x" });
    // default baseline: not denied by the role gate (asks → scripted dialog returns undefined → block by ask, not by role)
    assert.ok(!allowed?.reason?.includes("not allowed here"));
  } finally {
    h.dispose();
  }
});

test("ROLES: team-lead denies every subagent spawn and keeps write/bash/open_session (I10)", async () => {
  const h = boot({ flags: { "permission-mode": "team-lead" }, tools: ALL_TOOLS });
  try {
    await h.sessionStart();
    const active = h.activeTools();
    for (const t of ["write", "edit", "bash", "intercom", "open_session"]) assert.ok(active.includes(t), `${t} active`);
    for (const t of ["subagent", "subagents_enable", "agent_bg", "bash_bg"]) assert.ok(!active.includes(t), `${t} inactive`);
    const r = await h.toolCall("subagent", { agent: "scout", task: "x" });
    assert.equal(r?.block, true);
  } finally {
    h.dispose();
  }
});

test("ROLES: --permission-agents narrows spawns in a plain mode too", async () => {
  const h = boot({ flags: { "permission-mode": "bypassPermissions", "permission-agents": "scout" }, tools: ALL_TOOLS });
  try {
    await h.sessionStart();
    assert.equal((await h.toolCall("subagent", { agent: "worker", task: "x" }))?.block, true);
    assert.equal(await h.toolCall("subagent", { agent: "scout", task: "x" }), undefined);
  } finally {
    h.dispose();
  }
});

test("ROLES: mode carrier from a team-lead newSession wins over flags; exit carrier restores tools", async () => {
  const enter = boot({
    tools: ALL_TOOLS,
    sessionEntries: [{ type: "custom", customType: MODE_CARRIER_TYPE, data: { mode: "team-lead", previousMode: "default", restoreTools: ALL_TOOLS, handoff: "FRAMING + SUMMARY" } }],
  });
  try {
    await enter.sessionStart();
    assert.ok(!enter.activeTools().includes("subagent"));
    // The handoff is delivered on the first turn (after the first system
    // message, stable position on replay), exactly once, instead of the framing.
    const first = await enter.beforeAgentStart({});
    assert.equal(first?.message?.customType, "pi-permissions-handoff");
    assert.equal(first?.message?.content, "FRAMING + SUMMARY");
    assert.equal(await enter.beforeAgentStart({}), undefined);
  } finally {
    enter.dispose();
  }

  // /reload or resume of a session that already has model turns: no re-delivery.
  const reloaded = boot({
    tools: ALL_TOOLS,
    sessionEntries: [
      { type: "custom", customType: MODE_CARRIER_TYPE, data: { mode: "team-lead", handoff: "X" } },
      { type: "message", message: { role: "assistant", content: "hi" } },
    ],
  });
  try {
    await reloaded.sessionStart();
    assert.equal(await reloaded.beforeAgentStart({}), undefined);
  } finally {
    reloaded.dispose();
  }

  const exit = boot({
    tools: ALL_TOOLS,
    sessionEntries: [{ type: "custom", customType: MODE_CARRIER_TYPE, data: { mode: "default", restoreTools: ["read", "bash"] } }],
  });
  try {
    await exit.sessionStart();
    assert.deepEqual(exit.activeTools(), ["read", "bash"]);
  } finally {
    exit.dispose();
  }
});

test("ROLES: /team-lead with no conversation yet still opens a newSession, without a summary", async () => {
  // No in-place switch: it let other extensions' per-turn loader re-activation
  // settle the tool set, which recorded a mid-conversation delta on turn 2.
  const h = boot({ flags: { "permission-mode": "default" }, tools: ALL_TOOLS, sessionEntries: [] });
  try {
    await h.sessionStart();
    await h.command("team-lead");
    // This session is untouched; the switch happened via newSession.
    assert.ok(h.activeTools().includes("subagent"));
    assert.equal(h.newSessions.length, 1);
    const carrier = h.newSessions[0].customEntries.find((e) => e.customType === MODE_CARRIER_TYPE)?.data;
    assert.equal(carrier?.mode, "team-lead");
    assert.equal(carrier?.previousMode, "default");
    assert.deepEqual(carrier?.restoreTools, ALL_TOOLS);
    assert.equal(carrier?.handoff, undefined, "no conversation \u2192 no summary call, no handoff");
    assert.ok(!h.notifications.some((n) => /Summarizing/.test(n.message)));
  } finally {
    h.dispose();
  }

  // The replacement session: the carrier narrows tools and the plain framing
  // is delivered once on the first turn.
  const next = boot({
    tools: ALL_TOOLS,
    sessionEntries: [{ type: "custom", customType: MODE_CARRIER_TYPE, data: { mode: "team-lead", previousMode: "default", restoreTools: ALL_TOOLS } }],
  });
  try {
    await next.sessionStart();
    assert.ok(!next.activeTools().includes("subagent"));
    const first = await next.beforeAgentStart({});
    assert.equal(first?.message?.customType, "team-lead-context");
    assert.match(first?.message?.content ?? "", /TEAM-LEAD MODE/);
    assert.equal(await next.beforeAgentStart({}), undefined);
    // Leaving before any model turn is a newSession too, restoring the snapshot.
    await next.command("team-lead");
    const exit = next.newSessions[0]?.customEntries[0]?.data;
    assert.equal(exit?.mode, "default");
    assert.deepEqual(exit?.restoreTools, ALL_TOOLS);
    assert.equal(exit?.handoff, undefined);
  } finally {
    next.dispose();
  }
});

test("ROLES: /ideation from team-lead passes the launchModes gate and fails cleanly without herdr", async () => {
  // Hermetic: never launch a real pane from the test process (this suite may run inside herdr).
  const h = boot({ flags: { "permission-mode": "team-lead" }, tools: ALL_TOOLS, env: { HERDR_ENV: "0" } });
  try {
    await h.sessionStart();
    // /ideation from team-lead is allowed by launchModes but herdr is absent in tests → a herdr error, not a mode error
    await h.command("ideation");
    const last = h.notifications.at(-1)!;
    assert.match(last.message, /Could not open ideation session: .*herdr/);
  } finally {
    h.dispose();
  }
});
