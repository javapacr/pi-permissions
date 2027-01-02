/** #29: the extension loads itself into every local child, and `Agent` rules hold there for starts no tool call showed the parent. */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GUARD_FILE, isRunning } from "../required.ts";
import { SESSION_POLICIES_ENV, SPAWN_POLICY_ENV, dropSessionPolicy, readSpawnPolicy, setSessionPolicy } from "../spawn.ts";
import { emit } from "./fixtures/pi-subagents/emit.ts";
import { registerRequiredChildExtensions, registry } from "./fixtures/pi-subagents/required-child-extensions.ts";
import { leadOutcome, leadScenarios } from "./fix-29-scenarios.ts";
import { withHarness, type Harness, type HarnessOptions } from "./harness.ts";

const tag = (name: string) => `<active_agent name="${name}"/>\n\nAgent body.`;
const bypass = "bypassPermissions";
const reasonOf = async (h: Harness, tool: string, input: Record<string, unknown>) => (await h.toolCall(tool, input, false))?.reason as string | undefined;
const bash = (h: Harness, command = "touch x") => reasonOf(h, "bash", { command });
const foreground = (agent: string) => ({ agent, task: "t", async: false });
const config = (permissions: Record<string, unknown>, rest: Record<string, unknown> = {}) => ({ permissions, ...rest });
const agentFile = (name: string, fields = "") => `---\nname: ${name}\ndescription: d\n${fields}---\nBody.\n`;

/** A session with a foreground child booted in its process, as pi-subagents does: the guard copy, or another one. */
async function withChild(
  parent: HarnessOptions & { before?: (h: Harness) => Promise<void> },
  agent: string,
  fn: (child: Harness, parent: Harness) => Promise<void>,
  child: HarnessOptions = {},
) {
  await withHarness({ flags: { "permission-mode": bypass }, session: { file: "/s/parent" }, ...parent }, async (h) => {
    await parent.before?.(h);
    await h.sessionStart();
    await withHarness({
      required: true, userConfig: parent.userConfig, env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! },
      systemPrompt: tag(agent), session: { file: `/s/${agent}`, parent: "/s/parent" }, ...child,
    }, async (c) => {
      await c.sessionStart();
      await c.agentStart({ customPrompt: tag(agent) });
      await fn(c, h);
    });
  });
}

// ------------------------------------------------------------ registration

test("#29 a session registers the guard for its children, once, until another session has started", async () => {
  await withHarness({}, async (h) => {
    await h.sessionStart();
    assert.deepEqual(registry().get(h.sessionId), [{ id: "pi-permissions", path: realpathSync(GUARD_FILE) }]);
    await h.sessionStart(); // pi can send it twice for one session
    assert.equal(registry().get(h.sessionId)?.length, 1);
    assert.deepEqual(h.notifications, []);
    // pi-subagents stops its workflows in its own shutdown handler, which may come much later.
    await h.shutdown();
    assert.equal(registry().has(h.sessionId), true);
    await withHarness({}, async (next) => {
      await next.sessionStart();
      assert.equal(registry().has(h.sessionId), false);
    });
  });
});

test("#29 a child that starts while its session ends still gets the session's policy", async () => {
  const userConfig = config({ deny: ["Agent(w)"] }, { children: { agentModes: { strict: "default" } } });
  let sharedAfter: string | undefined;
  await withHarness({ userConfig, flags: { "permission-mode": bypass }, session: { file: "/s/ending" } }, async (h) => {
    await h.sessionStart();
    await h.shutdown();
    sharedAfter = process.env[SPAWN_POLICY_ENV];
    const child = (agent: string) => ({ required: true, systemPrompt: tag(agent), session: { file: `/s/${agent}`, parent: "/s/ending" } });
    await withHarness(child("strict"), async (c) => {
      await c.sessionStart();
      await c.agentStart({ customPrompt: tag("strict") });
      assert.match(await bash(c) ?? "", /Default mode/);
    });
    await withHarness(child("w"), async (c) => assert.rejects(c.sessionStart(), /deny rule Agent\(w\)/));
  });
  assert.equal(sharedAfter, undefined, "the shared policy goes at once, as before");
});

test("#29 the next session's policy replaces that of an ended one, also for a child it resumes", async () => {
  const names = () => Object.keys(JSON.parse(process.env[SESSION_POLICIES_ENV] ?? "{}"));
  for (const [before, after, blocked] of [["default", bypass, false], [bypass, "default", true]] as const) {
    await withHarness({ flags: { "permission-mode": before }, session: { file: "/s/old" } }, async (old) => {
      await old.sessionStart();
      await old.shutdown();
      await withHarness({ flags: { "permission-mode": after }, session: { file: "/s/new" } }, async (h) => {
        await h.sessionStart();
        assert.deepEqual(names(), ["/s/new"]);
        const env = { [SPAWN_POLICY_ENV]: JSON.stringify({ ...JSON.parse(process.env[SPAWN_POLICY_ENV]!), pid: 1 }) };
        await withHarness({ child: true, required: true, env, systemPrompt: tag("free"), session: { file: "/s/free", parent: "/s/old" } }, async (c) => {
          await c.sessionStart();
          await c.agentStart({ customPrompt: tag("free") });
          assert.equal(await bash(c) !== undefined, blocked, `${before} then ${after}`);
        });
      });
    });
  }
});

const late: HarnessOptions = { commands: ["subagents", "permissions"], flags: { "permission-mode": bypass }, userConfig: config({ deny: ["Agent(w)"] }) };
const settled = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((next) => setTimeout(next, 5));
};

test("#29 listed after pi-subagents, it has the rules ready when that one resumes a workflow", async () => {
  await withHarness({ ...late, session: { file: "/s/late" } }, async (h) => {
    await h.subagentsReady();
    assert.equal(readSpawnPolicy()?.mode, "default", "children with their own copy stay strict until session_start");
    assert.deepEqual(readSpawnPolicy()?.agentRules?.map(({ spec }) => spec), ["Agent(w)"]);
    assert.equal(JSON.parse(process.env[SESSION_POLICIES_ENV]!)["/s/late"].mode, bypass, "the guard goes by the session's own mode");
    assert.equal(registry().has(h.sessionId), false, "another extension may still register");
    await h.subagentsStarted();
    const entry = registry().get(h.sessionId);
    assert.ok(entry);
    await h.sessionStart();
    assert.deepEqual(h.notifications, []);
    assert.equal(registry().get(h.sessionId), entry);
    await h.subagentsReady(); // listed first, both come after session_start
    await h.subagentsStarted();
    assert.equal(registry().get(h.sessionId), entry);
  });
});

test("#29 a command or delegated start before its session_start gets the guard too", async () => {
  for (const event of ["subagent:slash:started", "prompt-template:subagent:started"]) {
    await withHarness(late, async (h) => {
      await h.subagentsReady();
      await h.subagentsStarted(event);
      assert.ok(registry().has(h.sessionId), event);
    });
  }
});

test("#29 after /reload another extension can register before this one", async () => {
  await withHarness({ session: { id: "reloaded" } }, async (h) => {
    await h.sessionStart();
    await h.shutdown();
    assert.ok(registry().has("reloaded"));
    await withHarness({ session: { id: "reloaded" } }, async (again) => {
      await again.boot(); // extensions load before any session_start
      assert.equal(registry().has("reloaded"), false);
    });
  });
});

test("#29 an extension between the two can still register its own guard, with or without this one", async () => {
  for (const both of [true, false]) {
    await withHarness(late, async (h) => {
      await h.subagentsReady();
      const other = registerRequiredChildExtensions({ sessionId: h.sessionId, extensions: [{ id: "other", path: import.meta.filename }, ...(both ? [{ id: "mine", path: GUARD_FILE }] : [])] });
      try {
        await h.sessionStart();
        assert.equal(registry().get(h.sessionId)?.[0]?.id, "other");
        assert.equal(h.notifications.length, both ? 0 : 1);
      } finally {
        other.dispose();
      }
    });
  }
});

test("#29 a child registers nothing: pi-subagents hands the requirement on itself", async () => {
  for (const options of [{ child: true }, { required: true }]) {
    await withHarness(options, async (h) => {
      await h.sessionStart();
      assert.equal(registry().has(h.sessionId), false);
    });
  }
});

test("#29 without pi-subagents nothing is registered, warned about or blocked", async () => {
  await withHarness({ tools: ["bash"], toolsPath: "/nowhere/index.ts" }, async (h) => {
    await h.sessionStart();
    assert.equal(registry().has(h.sessionId), false);
    assert.deepEqual(h.notifications, []);
    assert.equal(await bash(h), undefined);
  });
});

/** An installed pi-subagents without the function, like an old version. */
async function withOldPackage(fn: (toolsPath: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "piperm-old-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "pi-subagents", exports: { ".": "./index.ts" } }));
    await fn(join(root, "index.ts"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** What is blocked and what still starts while the guard is missing. */
async function assertUnguarded(h: Harness, why: RegExp) {
  for (const [tool, input] of [
    ["subagent", foreground("free")],
    ["subagent", { agent: "free", task: "t", clarify: true }],
    ["subagent", { agent: "free", task: "t", options: { clarify: true } }],
    ["subagent", { agent: "fgfile", task: "t" }],
    ["subagent_launch", { workflowRunId: "r", key: "k", ...foreground("free") }],
    ["subagent_workflow", { script: "x" }],
    ["subagent_refine", { op: "refine", agent: "free" }],
  ] as const) {
    const reason = await reasonOf(h, tool, { ...input });
    assert.match(reason ?? "", /where pi-permissions is not loaded/, `${tool} ${JSON.stringify(input)}`);
    assert.match(reason ?? "", why);
  }
  for (const [tool, input] of [
    ["subagent", { agent: "free", task: "t" }],
    ["subagent", { tasks: [{ agent: "free", task: "t" }] }],
    ["subagent_launch", { workflowRunId: "r", key: "k", agent: "free", task: "t" }],
    ["subagent_resume", { id: "r", message: "m" }],
    ["subagent_refine", { op: "show", agent: "free" }],
  ] as const) {
    assert.equal(await reasonOf(h, tool, { ...input }), undefined, `${tool} ${JSON.stringify(input)}`);
  }
}

test("#29 when the guard cannot be loaded, the user is told and starts that can run in the foreground are blocked", async () => {
  await withOldPackage(async (toolsPath) => {
    await withHarness({ toolsPath, flags: { "permission-mode": bypass } }, async (h) => {
      h.writeAgentDef("free.md", { name: "free" });
      h.writeAgentDef("fgfile.md", { name: "fgfile", async: "false" });
      await h.sessionStart();
      assert.match(h.notifications.map(({ message }) => message).join("\n"), /not loaded into the subagents of this session.*update pi-subagents/);
      await assertUnguarded(h, /update pi-subagents/);
    });
  });
  const other = registerRequiredChildExtensions({ sessionId: "held", extensions: [{ id: "other", path: import.meta.filename }] });
  try {
    await withHarness({ session: { id: "held" }, flags: { "permission-mode": bypass } }, async (h) => {
      h.writeAgentDef("free.md", { name: "free" });
      h.writeAgentDef("fgfile.md", { name: "fgfile", async: "false" });
      await h.sessionStart();
      await assertUnguarded(h, /add .*guard\.ts to its list/);
    });
  } finally {
    other.dispose();
  }
});

test("#29 another extension's subagent tool is left alone, a renamed copy of pi-subagents is not", async () => {
  for (const [tools, blocked] of [[["subagent"], false], [["subagent", "subagent_workflow"], true]] as const) {
    await withHarness({ tools: [...tools], toolsPath: "/nowhere/index.ts", flags: { "permission-mode": bypass } }, async (h) => {
      await h.sessionStart();
      assert.equal(h.notifications.length > 0, blocked);
      assert.equal(await reasonOf(h, "subagent", foreground("free")) !== undefined, blocked);
    });
  }
});

test("#29 a renamed copy whose tools are hidden shows by its commands, and a project's prompts are no pi-subagents", async () => {
  await withHarness({ tools: ["subagent"], toolsPath: "/nowhere/index.ts", commands: ["subagents-doctor"] }, async (h) => {
    await h.sessionStart();
    assert.match(h.notifications[0]?.message ?? "", /not from a package named pi-subagents/);
  });
  await withHarness({ tools: ["bash"], toolsPath: "/nowhere/index.ts", commands: ["prompt:subagents"] }, async (h) => {
    await h.sessionStart();
    assert.equal(registry().has(h.sessionId), false);
  });
});

test("#29 another extension's registration that includes the guard is enough", async () => {
  const both = registerRequiredChildExtensions({ sessionId: "both", extensions: [{ id: "other", path: import.meta.filename }, { id: "mine", path: GUARD_FILE }] });
  try {
    await withHarness({ session: { id: "both" }, flags: { "permission-mode": bypass } }, async (h) => {
      await h.sessionStart();
      assert.deepEqual(h.notifications, []);
      assert.equal(await reasonOf(h, "subagent", foreground("free")), undefined);
    });
    assert.equal(registry().has("both"), true, "not this extension's to dispose");
  } finally {
    both.dispose();
  }
});

test("#29 a child started without the guard blocks its own foreground starts", async () => {
  await withHarness({ child: true, guarded: false }, async (h) => {
    h.writeAgentDef("free.md", { name: "free" });
    h.writeAgentDef("fgfile.md", { name: "fgfile", async: "false" });
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("lead") });
    await assertUnguarded(h, /did not load it there/);
  });
});

// ------------------------------------------------------------ the guard in a foreground child

test("#29 a foreground child of a bypass session keeps to deny rules and the safety floor", async () => {
  await withChild({ userConfig: config({ deny: ["Bash(touch DENIED*)"] }) }, "free", async (child) => {
    assert.match(await bash(child, "touch DENIED") ?? "", /Denied by rule/);
    assert.match(await bash(child, "cp ~/.netrc x") ?? "", /safety floor/);
    assert.equal(await bash(child), undefined);
    assert.deepEqual([child.registrations.flags, child.registrations.commands, child.registrations.shortcuts], [[], [], []]);
  });
});

test("#29 it runs in its own mode, and a defaultMode limits only a child that lists the extension itself", async () => {
  const pinned = config({}, { children: { agentModes: { strict: "default" } } });
  await withChild({ userConfig: pinned }, "strict", async (child) => assert.match(await bash(child) ?? "", /Default mode/));
  await withChild({ userConfig: pinned }, "free", async (child) => assert.equal(await bash(child), undefined));
  const byDefault = config({}, { defaultMode: "default" });
  await withChild({ userConfig: byDefault }, "free", async (child) => assert.equal(await bash(child), undefined));
  await withChild({ userConfig: byDefault }, "free", async (child) => assert.match(await bash(child) ?? "", /Default mode/), { required: false });
});

test("#29 an agent of another package named like a built-in alias does not get that agent's looser mode (#46)", async () => {
  const loose = config({}, { children: { agentModes: { worker: bypass } } });
  await withChild({ userConfig: loose, flags: { "permission-mode": "default" } }, "coder", async (child) => assert.match(await bash(child) ?? "", /Default mode/));
});

test("#29 a child that only has the guard can return its structured result in every mode", async () => {
  await withHarness({ child: true, required: true, userConfig: config({}, { children: { agentModes: { free: "default" } } }) }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("free") });
    assert.equal(await reasonOf(h, "structured_output", { value: {} }), undefined, "in the background, extensions: []");
    assert.match(await bash(h) ?? "", /Default mode/);
  });
  await withChild({ flags: { "permission-mode": "default" } }, "free", async (child) => {
    assert.equal(await reasonOf(child, "structured_output", { value: {} }), undefined);
  });
  await withChild({ userConfig: config({ deny: ["structured_output"] }) }, "free", async (child) => {
    assert.match(await reasonOf(child, "structured_output", { value: {} }) ?? "", /Denied by rule/);
  });
});

test("#29 where the child also runs index.ts, that copy acts alone", async () => {
  await withChild({ userConfig: config({ deny: ["Bash(touch DENIED*)"] }) }, "free", async (listed) => {
    await withHarness({
      required: true, userConfig: config({ deny: ["Bash(touch DENIED*)"] }), env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! },
      systemPrompt: tag("free"), session: { id: listed.sessionId, file: "/s/free", parent: "/s/parent" },
    }, async (guard) => {
      await guard.sessionStart();
      const before = process.env[SPAWN_POLICY_ENV];
      await guard.agentStart({ customPrompt: tag("free") });
      assert.equal(process.env[SPAWN_POLICY_ENV], before, "published nothing");
      assert.equal(await bash(guard, "touch DENIED"), undefined);
      assert.match(await bash(listed, "touch DENIED") ?? "", /Denied by rule/);
    });
  }, { required: false });
});

test("#29 a copy of index.ts that takes the child for a session of its own does not replace the guard", async () => {
  const rules = config({ deny: ["Bash(touch DENIED*)"] });
  await withHarness({ session: { id: "same" }, userConfig: rules }, async (listed) => {
    await listed.sessionStart(); // no <active_agent> tag in its prompt
    await withHarness({ required: true, userConfig: rules, session: { id: "same" } }, async (guard) => {
      await guard.sessionStart();
      await guard.agentStart({});
      assert.match(await bash(guard, "touch DENIED") ?? "", /Denied by rule/);
    });
  });
});

test("#29 a child in the same process follows the session that started it, not another one's policy", async () => {
  const modes = (agentModes: Record<string, string>) => config({ allow: ["subagent_workflow", "subagent"] }, { children: { agentModes } });
  const grandchild = async (agentModes: Record<string, string>, mode: string, session: { file?: string; parent?: string }, lead: { file?: string } = { file: "/s/lead" }) => {
    let blocked: boolean | undefined;
    await withChild({ userConfig: modes(agentModes), flags: { "permission-mode": mode } }, "lead", async (leadChild) => {
      assert.equal(await leadChild.toolCall("subagent_workflow", { script: "x" }), undefined);
      await withHarness({
        required: true, userConfig: modes({}), env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! }, systemPrompt: tag("free"), session,
      }, async (child) => {
        await child.sessionStart();
        await child.agentStart({ customPrompt: tag("free") });
        blocked = await bash(child) !== undefined;
      });
    }, { session: { ...lead, parent: "/s/parent" } });
    return blocked;
  };
  const byLead = { file: "/s/free", parent: "/s/lead" };
  assert.equal(await grandchild({ lead: "default" }, bypass, byLead), true, "stricter lead");
  assert.equal(await grandchild({ lead: bypass }, "default", byLead), false, "looser lead");
  assert.equal(await grandchild({ lead: "default" }, bypass, { file: "/s/free", parent: "/s/parent" }), false, "the lead's sibling");
  assert.equal(await grandchild({ lead: "default" }, bypass, {}, {}), true, "sessions without files: the strictest that started an agent");
});

test("#29 a foreground child leaves the other children of its parent alone", async () => {
  const pinned = config({ allow: ["subagent"] }, { children: { agentModes: { strict: "default", loose: bypass } } });
  for (const mode of [bypass, "default"]) {
    await withChild({ userConfig: pinned, flags: { "permission-mode": mode } }, "strict", async (child) => {
      const shared = process.env[SPAWN_POLICY_ENV];
      await child.toolCall("subagent", { agent: "other", task: "t" });
      assert.equal(process.env[SPAWN_POLICY_ENV], shared);
      // What a resume or a schedule tick of the parent starts now.
      const env = { [SPAWN_POLICY_ENV]: JSON.stringify({ ...JSON.parse(shared!), pid: 1 }) };
      await withHarness({ child: true, userConfig: pinned, env }, async (other) => {
        await other.sessionStart();
        await other.agentStart({ customPrompt: tag("loose") });
        assert.equal(await bash(other), undefined, mode);
      });
    });
  }
});

test("#29 a lead in a runner process keeps its own mode after a stricter foreground child", async () => {
  const pinned = config({}, { children: { agentModes: { strict: "default" } } });
  await withHarness({ child: true, userConfig: pinned, session: { file: "/s/lead" } }, async (lead) => {
    await lead.sessionStart();
    await lead.agentStart({ customPrompt: tag("lead") });
    await lead.toolCall("subagent_workflow", { script: "x" });
    await withHarness({ child: true, required: true, userConfig: pinned, systemPrompt: tag("strict"), session: { file: "/s/strict", parent: "/s/lead" }, env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! } }, async (child) => {
      await child.sessionStart();
      await child.agentStart({ customPrompt: tag("strict") });
      assert.match(await bash(child) ?? "", /Default mode/);
    });
    await lead.toolCall("subagent", { agent: "free", task: "t" });
    assert.equal(readSpawnPolicy()?.mode, bypass);
  });
});

test("#29 a background child finds the policy of the foreground child that started it", async () => {
  const pinned = config({ allow: ["subagent_workflow"] }, { children: { agentModes: { strict: "default" } } });
  await withChild({ userConfig: pinned }, "strict", async (child) => {
    await child.toolCall("subagent_workflow", { script: "x" });
    const handedOn = JSON.parse(process.env[SESSION_POLICIES_ENV]!);
    assert.equal(handedOn["/s/strict"].mode, "default");
    assert.equal(handedOn["/s/parent"].mode, bypass);
  });
});

test("#29 a pi session started from another one's shell takes neither its Agent rules nor its approvals", async () => {
  const env = { [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, mode: bypass, agentModes: {}, answered: ["x"], agentRules: [{ action: "deny", agent: "w", spec: "Agent(w)", source: "/other" }] }) };
  await withHarness({ env, userConfig: config({ ask: ["Agent(z)"] }) }, async (h) => {
    await h.sessionStart();
    assert.deepEqual(readSpawnPolicy()?.agentRules?.map(({ spec }) => spec), ["Agent(z)"]);
    assert.equal(readSpawnPolicy()?.answered, undefined);
  });
});

test("#29 the user hears when pi-subagents can resume a workflow before the guard is registered", async () => {
  const warned = async (commands: string[], config?: Record<string, unknown>) => {
    let text = "";
    await withHarness({ commands }, async (h) => {
      if (config) {
        mkdirSync(join(h.agentDir, "extensions", "subagent"), { recursive: true });
        writeFileSync(join(h.agentDir, "extensions", "subagent", "config.json"), JSON.stringify(config));
      }
      await h.sessionStart();
      text = h.notifications.map(({ message }) => message).join("\n");
    });
    return text;
  };
  assert.match(await warned(["subagents", "permissions"]), /List pi-permissions before pi-subagents/);
  assert.equal(await warned(["permissions", "subagents"]), "");
  assert.equal(await warned(["subagents", "permissions"], { autoResume: false }), "");
});

// ------------------------------------------------------------ Agent rules

const rules = (action: "deny" | "ask", spec: string) => config({ [action]: [spec], allow: ["subagent", "subagent_launch"] });
const starts = async (userConfig: Record<string, unknown>, agent: string, before?: (h: Harness) => Promise<void>, child: HarnessOptions = {}, parent: HarnessOptions = {}) => {
  try {
    let reason: string | undefined;
    await withChild({ ...parent, userConfig, before: async (h) => {
      await h.sessionStart();
      await before?.(h);
    } }, agent, async (c) => {
      reason = await bash(c);
    }, child);
    return reason;
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
};

test("#29 a deny rule stops a start the parent never saw, before the first prompt", async () => {
  assert.match(await starts(rules("deny", "Agent(w)"), "w") ?? "", /^refused: .*deny rule Agent\(w\) \(from .*permissions\.json\)/);
  assert.match(await starts(rules("deny", "Agent"), "w") ?? "", /^refused: .*deny rule Agent /);
  assert.match(await starts(rules("deny", "Agent(w)"), "team.w") ?? "", /^refused: /, "a packaged agent by its short name");
  assert.equal(await starts(rules("deny", "Agent(w)"), "other"), undefined);
});

test("#29 an ask rule stops it too, until the agent's start was approved in this session", async () => {
  const approve = (input: Record<string, unknown>, tool = "subagent") => async (h: Harness) => {
    h.choices.push("Allow now");
    assert.equal(await h.toolCall(tool, input), undefined);
  };
  assert.match(await starts(rules("ask", "Agent(w)"), "w") ?? "", /^refused: .*Start it once as w with the subagent tool/);
  assert.equal(await starts(rules("ask", "Agent(w)"), "w", approve({ agent: "w", task: "t" })), undefined);
  assert.equal(await starts(rules("ask", "Agent(w)"), "w", approve({ tasks: [{ agent: "w", task: "t" }] })), undefined);
  assert.equal(await starts(rules("ask", "Agent(w)"), "w", approve({ workflowRunId: "r", key: "k", agent: "w", task: "t" }, "subagent_launch")), undefined);
  const denied = async (h: Harness) => {
    h.choices.push("Deny");
    assert.ok((await h.toolCall("subagent", { agent: "w", task: "t" }))?.block);
  };
  assert.match(await starts(rules("ask", "Agent(w)"), "w", denied) ?? "", /^refused: /);
  const thenMode = async (h: Harness) => {
    await approve({ agent: "w", task: "t" })(h);
    await h.cycleMode();
  };
  assert.match(await starts(rules("ask", "Agent(w)"), "w", thenMode) ?? "", /^refused: /, "a mode change takes approvals back");
});

test("#29 an approved start by a name the session cannot trace is not refused in the child", async () => {
  const approve = (agent: string, tool = "subagent") => async (h: Harness) => {
    h.choices.push("Allow now");
    assert.equal(await h.toolCall(tool, tool === "subagent" ? { agent, task: "t" } : { script: "x" }), undefined);
  };
  // `sc` is an alias of `scanned` in a directory this extension does not read.
  assert.equal(await starts(rules("ask", "Agent"), "scanned", approve("sc")), undefined, "untraced");
  // The installed pi-subagents knows it.
  assert.equal(await starts(rules("ask", "Agent"), "traced-real", approve("traced")), undefined);
  assert.match(await starts(rules("ask", "Agent"), "unrelated", approve("traced")) ?? "", /^refused: /, "a traced start answers for its own agent only");
  assert.equal(await starts(rules("ask", "Agent"), "traced-user", approve("traced"), { }, { trusted: false }), undefined, "without the project's own agents");
  // A start nobody was asked about answers for nothing.
  for (const agent of ["typo", "sc"]) {
    const unasked = async (h: Harness) => void assert.equal(await h.toolCall("subagent", { agent, task: "t" }), undefined);
    assert.match(await starts(rules("ask", "Agent(w)"), "w", unasked) ?? "", /^refused: /, agent);
  }
  // An alias in a file it does read.
  const aliased = async (h: Harness) => {
    h.writeAgentDef("real.md", { name: "real", aliases: "short" });
    await approve("short")(h);
  };
  assert.equal(await starts(rules("ask", "Agent"), "real", aliased), undefined);
  assert.match(await starts(rules("ask", "Agent"), "unrelated", aliased) ?? "", /^refused: /);
});

test("#29 approving a workflow whose starts are not offered answers a rule on every agent", async () => {
  const tools = ["subagent", "subagent_workflow"];
  for (const [approved, expected] of [[true, undefined], [false, /^refused: /]] as const) {
    let reason: string | undefined;
    try {
      await withChild({ tools, userConfig: rules("ask", "Agent"), before: async (h) => {
        await h.sessionStart();
        if (!approved) return;
        h.choices.push("Allow now");
        assert.equal(await h.toolCall("subagent_workflow", { script: "x" }), undefined);
      } }, "w", async (c) => { reason = await bash(c); });
    } catch (error) {
      reason = `refused: ${(error as Error).message}`;
    }
    if (expected) assert.match(reason ?? "", expected);
    else assert.equal(reason, undefined);
  }
});

test("#29 a changed rule takes the approval back", async () => {
  await withHarness({ fakeWatch: true, flags: { "permission-mode": bypass }, projectConfig: config({ ask: ["Agent(w)"] }) }, async (h) => {
    await h.sessionStart();
    h.choices.push("Allow now");
    assert.equal(await h.toolCall("subagent", { agent: "w", task: "t" }), undefined);
    assert.deepEqual(readSpawnPolicy()?.answered, ["w"]);
    h.write(".pi/permissions.json", JSON.stringify(config({ ask: ["Agent(w)", "Agent(x)"] })));
    h.fireWatchEvent(join(h.cwd, ".pi"), "permissions.json");
    await h.toolCall("read", { path: "a" });
    assert.equal(readSpawnPolicy()?.answered, undefined);
    assert.deepEqual(readSpawnPolicy()?.agentRules?.map(({ spec }) => spec).filter((spec) => spec.startsWith("Agent")), ["Agent(w)", "Agent(x)"]);
  });
});

test("#29 project text that names another agent neither stops nor frees a child; its own prompt decides", async () => {
  const forged = (name: string) => `${tag(name)}\n${tag("w")}`;
  for (const [denied, expected] of [["w", /deny rule Agent\(w\)/], ["forged", undefined]] as const) {
    const reason = await starts(rules("deny", `Agent(${denied})`), "w", undefined, { systemPrompt: forged("forged") });
    if (expected) assert.match(reason ?? "", expected);
    else assert.equal(reason, undefined);
  }
});

test("#29 a background child that only has index.ts keeps to the parent's Agent rules as well", async () => {
  const env = { [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, mode: bypass, agentModes: {}, agentRules: [{ action: "deny", agent: "w", spec: "Agent(w)", source: "f" }] }) };
  for (const [agent, expected] of [["w", true], ["x", false]] as const) {
    await withHarness({ child: true, env }, async (h) => {
      await h.sessionStart();
      await h.agentStart({ customPrompt: tag(agent) });
      assert.equal(await bash(h) !== undefined, expected, agent);
    });
  }
});

test("#29 a child hands its parent's Agent rules and approvals on, and a broken policy drops only what is broken", async () => {
  const agentRules = [{ action: "ask", agent: "w", spec: "Agent(w)", source: "f" }, { action: "allow", agent: "x" }, null, { action: "deny", agent: 3 }];
  const env = { [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, mode: bypass, agentModes: {}, agentRules, answered: ["w", 4] }) };
  await withHarness({ child: true, env }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("lead") });
    assert.deepEqual(readSpawnPolicy()?.agentRules, [{ action: "ask", agent: "w", spec: "Agent(w)", source: "f" }]);
    assert.deepEqual(readSpawnPolicy()?.answered, ["w"]);
  });
});

test("#29 a child's own start does not answer its parent's ask rule", async () => {
  const env = { [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, mode: bypass, agentModes: {}, agentRules: [{ action: "ask", agent: "w", spec: "Agent(w)", source: "f" }, { action: "ask", spec: "Agent", source: "f" }], answered: ["lead"] }) };
  await withHarness({ child: true, env, tools: ["subagent", "subagent_workflow"] }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("lead") });
    assert.equal(await h.toolCall("subagent", { agent: "w", task: "t" }), undefined);
    assert.equal(await h.toolCall("subagent_workflow", { script: "x" }), undefined);
    assert.equal(readSpawnPolicy()?.agentRules?.length, 2);
    assert.deepEqual([readSpawnPolicy()?.answered, readSpawnPolicy()?.answeredWorkflow], [["lead"], undefined]);
  });
});

test("#29 without session files, an approval counts whichever session started an agent last", async () => {
  const approve = async (h: Harness) => {
    h.choices.push("Allow now");
    assert.equal(await h.toolCall("subagent", { agent: "w", task: "t" }), undefined);
  };
  await withChild({ userConfig: config({ ask: ["Agent(w)"], allow: ["subagent"] }), session: {} }, "lead", async (lead, parent) => {
    assert.equal(await lead.toolCall("subagent", { agent: "x", task: "t" }), undefined);
    await approve(parent);
    await withHarness({ required: true, env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! }, systemPrompt: tag("w") }, async (c) => {
      await c.sessionStart();
      await c.agentStart({ customPrompt: tag("w") });
      assert.equal(await bash(c), undefined);
    });
  }, { session: {} });
});

test("#29 subagent_refine is checked as a start of reviewer", async () => {
  const refine = { op: "refine", agent: "w" };
  await withHarness({ flags: { "permission-mode": bypass }, userConfig: rules("deny", "Agent(reviewer)") }, async (h) => {
    await h.sessionStart();
    assert.match(await reasonOf(h, "subagent_refine", refine) ?? "", /Denied by rule Agent\(reviewer\)/);
    assert.equal(await reasonOf(h, "subagent_refine", { ...refine, op: "show" }), undefined);
  });
  await withHarness({ flags: { "permission-mode": bypass }, userConfig: rules("ask", "Agent(reviewer)") }, async (h) => {
    await h.sessionStart();
    h.choices.push("Allow now");
    assert.equal(await h.toolCall("subagent_refine", { ...refine }), undefined);
    assert.equal(h.dialogs.length, 1);
    assert.deepEqual(readSpawnPolicy()?.answered, ["reviewer"]);
  });
  // A reviewer pinned to a stricter mode runs in that mode; main let it run too.
  await withHarness({ flags: { "permission-mode": bypass } }, async (h) => {
    mkdirSync(join(h.cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(join(h.cwd, ".pi", "agents", "reviewer.md"), agentFile("reviewer", "permissionMode: default\n"));
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent_refine", { ...refine }), undefined);
    assert.deepEqual(readSpawnPolicy()?.spawnedModes, { reviewer: "default" });
  });
});

// ------------------------------------------------------------ council round 1 on PR #58

const fakeLead = { required: true, systemPrompt: tag("lead"), session: { file: "/s/lead", parent: "/s/parent" } };

test("#29 an RPC start or resume sent right after the announcement finds the guard registered (RC-afb1daf1a2c2)", async () => {
  for (const method of ["spawn", "resume"]) {
    for (const requestFirst of [false, true]) { // listed before this extension, the other one hears the announcement first
      await withHarness({ ...late, session: { file: "/s/rpc" } }, async (h) => {
        const events = [() => h.subagentsReady(), () => h.subagentsRequest(method)];
        if (requestFirst) events.reverse();
        await h.boot();
        const pending = events.map((send) => send());
        await Promise.resolve(); // what pi-subagents gives it at least
        assert.deepEqual(registry().get(h.sessionId), [{ id: "pi-permissions", path: realpathSync(GUARD_FILE) }]);
        assert.equal(JSON.parse(process.env[SESSION_POLICIES_ENV]!)["/s/rpc"].mode, bypass);
        await Promise.all(pending);
        assert.ok(registry().has(h.sessionId));
        await h.sessionStart();
        assert.deepEqual(h.notifications, []);
        assert.equal(registry().get(h.sessionId)?.length, 1);
      });
    }
  }
  await withHarness(late, async (h) => {
    await h.subagentsReady();
    await h.subagentsRequest("ping");
    assert.equal(registry().has(h.sessionId), false, "no start: another extension may still register");
  });
  await withOldPackage(async (toolsPath) => {
    await withHarness({ toolsPath, flags: { "permission-mode": bypass } }, async (h) => {
      await h.subagentsReady();
      await h.subagentsRequest("spawn");
      assert.equal(registry().has(h.sessionId), false, "what was held for it goes when the function is missing");
      await h.sessionStart();
      assert.match(h.notifications[0]?.message ?? "", /update pi-subagents/);
    });
  });
});

test("#29 a background child of a looser foreground lead is held as without the guard (RC-c08bc541f7b0)", async () => {
  const userConfig = config({ allow: ["Agent", "subagent_workflow"] }, { children: { agentModes: { lead: bypass } } });
  const child = async (start: Record<string, unknown> | undefined, session: { file?: string; parent?: string }, own: HarnessOptions = {}) => {
    let reason: string | undefined;
    await withHarness({ userConfig, flags: { "permission-mode": "default" }, session: { file: "/s/parent" } }, async (top) => {
      await top.sessionStart();
      // `x` is set in the lead's own project only.
      await withHarness({ ...fakeLead, userConfig, projectConfig: config({}, { children: { agentModes: { x: bypass } } }), env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! } }, async (lead) => {
        await lead.sessionStart();
        await lead.agentStart({ customPrompt: tag("lead") });
        assert.equal(await bash(lead), undefined);
        const input = { ...start };
        assert.equal(await lead.toolCall(start ? "subagent" : "subagent_workflow", start ? input : { script: "x" }), undefined);
        const env = {
          [SPAWN_POLICY_ENV]: JSON.stringify({ ...JSON.parse(process.env[SPAWN_POLICY_ENV]!), pid: 1 }),
          ...(input["extensionBindings"] ? { PI_SUBAGENT_EXTENSION_BINDINGS: JSON.stringify(input["extensionBindings"]) } : {}),
        };
        await withHarness({ child: true, userConfig, env, session, ...own }, async (w) => {
          await w.sessionStart();
          await w.agentStart({ customPrompt: tag("w") });
          reason = await bash(w);
          // What it hands on is no looser either.
          assert.equal(readSpawnPolicy()?.mode === bypass, reason === undefined);
          assert.equal(readSpawnPolicy()?.agentModes?.x, undefined);
          assert.equal(readSpawnPolicy()?.limits?.x, bypass);
          if (!own.userConfig) assert.deepEqual([readSpawnPolicy()?.agentModes?.w, readSpawnPolicy()?.spawnedModes?.w], [undefined, undefined]);
        });
      });
    });
    return reason;
  };
  assert.match(await child({ agent: "w", task: "t" }, { file: "/s/w", parent: "/s/lead" }) ?? "", /Default mode/, "single start");
  assert.match(await child(undefined, { file: "/s/w", parent: "/s/lead" }) ?? "", /Default mode/, "workflow");
  // An entry of its own still counts, as before.
  const pinned = config({}, { children: { agentModes: { w: bypass } } });
  assert.equal(await child(undefined, { file: "/s/w", parent: "/s/lead" }, { userConfig: pinned }), undefined);
});

test("#29 a mode from the lead's own project loosens no agent further down", async () => {
  const file = "---\nname: strict\ndescription: d\npermissionMode: default\n---\nBody.\n";
  const scenario = (modes: Record<string, string>, form: "workflow" | "single", mode = bypass) => ({
    base: { mode, files: { "code/proj/.pi/agents/strict.md": file }, call: { form, agent: "mid" } }, lead: bypass,
    elsewhere: modes, call: { form: "single" as const, agent: "mid", cwd: "../code/proj", async: true },
    grandchild: { form, agent: "strict", async: true }, before: false, saved: true,
  });
  for (const form of ["workflow", "single"] as const) {
    for (const mode of [bypass, "acceptEdits"]) assert.equal(await leadOutcome(withHarness, scenario({ strict: mode }, form), true), 0, `${form} ${mode}`);
  }
  // A stricter one still reaches it, through the child in between.
  const free = { ...scenario({ free: "default" }, "workflow"), grandchild: { form: "workflow" as const, agent: "free", async: true } };
  assert.equal(await leadOutcome(withHarness, free, true), 0);
  assert.equal(await leadOutcome(withHarness, { ...free, elsewhere: {} }, true), 2);
});

test("#29 a child keeps to a stricter lead even where the top session recorded it looser", async () => {
  const handed = (mode: string, spawnedModes: Record<string, string>) => ({ mode, agentModes: {}, spawnedModes });
  await withHarness({ child: true, session: { file: "/s/w", parent: "/s/strictlead" }, env: {
    [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, ...handed(bypass, { w: bypass }) }),
  } }, async (w) => {
    setSessionPolicy({ id: "x", file: "/s/strictlead" }, handed("default", {}) as never);
    try {
      await w.sessionStart();
      await w.agentStart({ customPrompt: tag("w") });
      assert.match(await bash(w) ?? "", /Default mode/);
    } finally {
      dropSessionPolicy({ id: "x", file: "/s/strictlead" });
    }
  });
});

test("#29 pi-subagents with its tools and commands hidden is found when it announces itself (RC-086773de4807)", async () => {
  const hidden = { tools: ["bash"], toolsPath: "/nowhere/index.ts", flags: { "permission-mode": bypass } };
  const ready = (h: Harness) => ({ session: { cwd: h.cwd, sessionId: h.sessionId } });
  for (const first of ["pi-subagents", "pi-permissions"]) {
    await withHarness(hidden, async (h) => {
      await h.boot();
      if (first === "pi-permissions") await h.sessionStart();
      emit(h.listener("subagents:rpc:v1:ready"), ready(h));
      if (first === "pi-permissions") assert.ok(registry().has(h.sessionId), "at once: the next listener may start a child");
      else await h.sessionStart();
      await settled(() => registry().has(h.sessionId));
      assert.equal(registry().get(h.sessionId)?.[0]?.path, realpathSync(GUARD_FILE));
      assert.deepEqual(h.notifications, [], first);
    });
    // Announced by code that no pi-subagents package holds: it cannot be guarded, so the user hears.
    await withHarness(hidden, async (h) => {
      await h.boot();
      if (first === "pi-permissions") await h.sessionStart();
      await h.subagentsReady();
      if (first === "pi-subagents") await h.sessionStart();
      await settled(() => h.notifications.length > 0);
      assert.match(h.notifications[0]?.message ?? "", /not loaded into the subagents of this session.*not from a package named pi-subagents/);
      assert.equal(registry().has(h.sessionId), false);
    });
  }
  // An older one that announces no session: its first start shows it.
  await withHarness(hidden, async (h) => {
    await h.sessionStart();
    emit(h.listener("subagent:async-started"), {});
    assert.ok(registry().has(h.sessionId));
    await settled(() => false);
  });
  // A session that ends meanwhile leaves nothing registered for good.
  await withHarness(hidden, async (h) => {
    await h.sessionStart();
    emit(h.listener("subagents:rpc:v1:ready"), ready(h));
    await h.shutdown();
    await settled(() => false);
    await withHarness({}, async (next) => {
      await next.sessionStart();
      assert.equal(registry().has(h.sessionId), false);
    });
  });
});

test("#29 a pi started from a subagent's shell is not stopped by an Agent rule (RC-778e644036d4)", async () => {
  const agentRules = [{ action: "ask", agent: "deployer", spec: "Agent(deployer)", source: "f" }, { action: "deny", spec: "Agent", source: "f" }];
  const env = { [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, mode: "default", agentModes: {}, agentRules }) };
  await withHarness({ child: true, guarded: false, env, userConfig: config({ allow: ["Bash(touch *)"], deny: ["Bash(touch DENIED*)"] }) }, async (h) => {
    await h.sessionStart();
    await h.agentStart({});
    assert.equal(await bash(h), undefined);
    assert.match(await bash(h, "touch DENIED") ?? "", /Denied by rule/);
    assert.match(await bash(h, "echo") ?? "", /Default mode/, "the mode still holds there");
  });
  // A child pi-subagents started has the guard: without a name it may be any agent.
  await withHarness({ child: true, env }, async (h) => {
    await h.sessionStart();
    await h.agentStart({});
    assert.match(await bash(h) ?? "", /deny rule Agent .*did not say which agent it is/);
  });
});

test("#29 an edited rule file counts for starts without a tool call (RC-ffdef72db1e4)", async () => {
  const shared = () => readSpawnPolicy()?.agentRules?.map(({ spec }) => spec) ?? [];
  const edit = (h: Harness, deny: string[], ask: string[] = []) => {
    h.write(".pi/permissions.json", JSON.stringify(config({ deny, ask })));
    h.fireWatchEvent(join(h.cwd, ".pi"), "permissions.json");
  };
  await withHarness({ fakeWatch: true, flags: { "permission-mode": bypass }, projectConfig: config({ deny: ["Agent(w)"] }), session: { file: "/s/edited" } }, async (h) => {
    await h.sessionStart();
    assert.deepEqual(shared(), ["Agent(w)"]);
    edit(h, []);
    await settled(() => shared().length === 0);
    assert.deepEqual(shared(), []);
    edit(h, ["Agent(x)"], ["Agent(z)", "Bash(touch ASK)"]);
    await settled(() => shared().length === 2);
    assert.deepEqual(shared(), ["Agent(x)", "Agent(z)"]);
    assert.deepEqual(JSON.parse(process.env[SESSION_POLICIES_ENV]!)["/s/edited"].agentRules.length, 2);
    // An approval from before the edit no longer counts, and the session's own approvals go at the next call, as before.
    h.choices.push("Allow for this session", "Allow now", "Deny");
    assert.equal(await bashAsked(h, "touch ASK"), undefined);
    assert.equal(await h.toolCall("subagent", { agent: "z", task: "t" }), undefined);
    assert.deepEqual(readSpawnPolicy()?.answered, ["z"]);
    edit(h, [], ["Agent(z)", "Bash(touch ASK)"]);
    await settled(() => shared().length === 1);
    assert.equal(readSpawnPolicy()?.answered, undefined);
    assert.ok(await bashAsked(h, "touch ASK"), "asked again");
    edit(h, ["Agent(late)"]);
    await h.shutdown();
    await new Promise((next) => setTimeout(next, 200));
    assert.equal(readSpawnPolicy(), undefined, "an ended session publishes nothing");
  });
});
const bashAsked = async (h: Harness, command: string) => (await h.toolCall("bash", { command }))?.reason as string | undefined;

test("#29 an approval given in a dialog that was open during an edit goes at the next call", async () => {
  await withHarness({ fakeWatch: true, flags: { "permission-mode": bypass }, projectConfig: config({ ask: ["Agent(w)"] }) }, async (h) => {
    await h.sessionStart();
    const edited = () => {
      h.write(".pi/permissions.json", JSON.stringify(config({ ask: ["Agent(w)", "Agent(x)"] })));
      h.fireWatchEvent(join(h.cwd, ".pi"), "permissions.json");
      return settled(() => readSpawnPolicy()?.agentRules?.length === 2);
    };
    h.duringDialog = edited;
    h.choices.push("Allow now");
    assert.equal(await h.toolCall("subagent", { agent: "w", task: "t" }), undefined);
    await h.toolCall("read", { path: "a" });
    assert.equal(readSpawnPolicy()?.answered, undefined);
  });
});

test("#29 an extension loaded while the session ends takes nothing from its other children (RC-ebe6c8510695)", async () => {
  await withHarness({ session: { id: "ending", file: "/s/ending2" }, flags: { "permission-mode": "default" } }, async (h) => {
    await h.sessionStart();
    await h.shutdown(true); // other extensions are still ending it
    await withHarness({ systemPrompt: tag("lister"), guarded: true, flags: { "permission-mode": bypass }, session: { file: "/s/lister", parent: "/s/ending2" } }, async (lister) => {
      await lister.sessionStart();
      await lister.agentStart({ customPrompt: tag("lister") });
      assert.ok(registry().has("ending"));
      assert.ok(JSON.parse(process.env[SESSION_POLICIES_ENV]!)["/s/ending2"]);
      assert.match(await bash(lister) ?? "", /Default mode/, "it is a child");
    });
    assert.ok(registry().has("ending"));
    assert.equal(readSpawnPolicy(), undefined);
  });
  await withHarness({ session: { file: "/s/ending3" } }, async (h) => {
    await h.sessionStart();
    await h.shutdown(true);
    await withHarness({ systemPrompt: tag("lister"), guarded: true, session: { file: "/s/lister", parent: "/s/ending3" } }, async (lister) => {
      await lister.sessionStart();
      await lister.agentStart({ customPrompt: tag("lister") });
      assert.equal(readSpawnPolicy()?.mode, bypass, "nor is it held to the strict start of a session of its own");
    });
  });
  // A session of its own that starts meanwhile still takes over.
  await withHarness({}, async (next) => {
    await next.sessionStart();
    assert.equal(registry().has("ending"), false);
  });
});

test("#29 a denied short name does not stop a packaged agent started by its alias (RC-3f236766e425)", async () => {
  const userConfig = rules("deny", "Agent(w)");
  const byAlias = async (h: Harness) => {
    h.writeAgentDef("w.md", { name: "w", package: "team", aliases: "tw" });
    assert.equal(await h.toolCall("subagent", { agent: "tw", task: "t" }), undefined);
  };
  assert.equal(await starts(userConfig, "team.w", byAlias), undefined);
  assert.match(await starts(userConfig, "team.w") ?? "", /^refused: /);
});

test("#29 /permissions says whether the children have the rules (RC-ef1c8af79757)", async () => {
  const shown = async (opts: HarnessOptions) => {
    let text = "";
    await withHarness(opts, async (h) => {
      await h.sessionStart();
      h.choices.push("🩺 Diagnostics (mode · rules · issues · children · hot-reload)", "📄 All");
      await h.permissionsCommand();
      text = h.dialogs.flatMap(({ options }) => options).find((line) => line.startsWith("Loaded into children:")) ?? "";
    });
    return text;
  };
  assert.match(await shown({}), /: yes$/);
  assert.match(await shown({ tools: ["bash"], toolsPath: "/nowhere/index.ts" }), /no pi-subagents found/);
  await withOldPackage(async (toolsPath) => assert.match(await shown({ toolsPath }), /: NO — .*update pi-subagents/));
});

test("#29 a child that only has the guard can ask its supervisor, one with its own copy cannot (RC-c1300efb791c)", async () => {
  for (const required of [true, false]) {
    await withHarness({ child: true, required, userConfig: config({}, { children: { agentModes: { free: "default" } } }) }, async (h) => {
      await h.sessionStart();
      await h.agentStart({ customPrompt: tag("free") });
      assert.equal(await reasonOf(h, "contact_supervisor", { message: "m" }) === undefined, required);
      assert.match(await reasonOf(h, "subagent_wait", {}) ?? "", /Default mode/);
    });
  }
});

test("#29 a foreground child that lists pi-subagents as well publishes no policy of its own at the announcement (RC-4ec170835f8f)", async () => {
  await withHarness({ flags: { "permission-mode": "default" }, session: {} }, async (parent) => {
    await parent.sessionStart();
    await withHarness({ systemPrompt: tag("lister"), guarded: true, flags: { "permission-mode": bypass }, env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! } }, async (child) => {
      await child.subagentsReady();
      await child.sessionStart();
      await new Promise((next) => setTimeout(next, 20));
      assert.equal(readSpawnPolicy()?.mode, "default");
      await child.subagentsStarted();
      assert.equal(registry().has(child.sessionId), false);
    });
  });
  // Nor does it hold the children of a bypass session to default mode.
  await withHarness({ session: { file: "/s/parent" } }, async (parent) => {
    await parent.sessionStart();
    await withHarness({ systemPrompt: tag("lister"), guarded: true, session: { file: "/s/lister", parent: "/s/parent" }, env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! } }, async (child) => {
      await child.subagentsReady();
      assert.equal(readSpawnPolicy()?.mode, bypass, "a sibling started meanwhile");
      await child.subagentsRequest("spawn");
      await child.sessionStart();
      await child.subagentsStarted();
      assert.equal(registry().has(child.sessionId), false, "pi-subagents hands the guard on itself");
      await child.agentStart({ customPrompt: tag("lister") });
      assert.equal(readSpawnPolicy()?.mode, bypass);
    });
  });
});

test("#29 the guard reloads an edited rule, publishes only once its child started an agent, and closes its watchers (RC-f10a5b82737c, RC-86490d2bec19)", async () => {
  const user = config({ deny: ["Bash(touch DENIED*)"] });
  await withChild({ userConfig: user }, "free", async (child) => {
    const open = () => child.fakeWatchHandles!.filter(({ closed }) => !closed).length;
    const edit = (permissions: Record<string, unknown>) => {
      writeFileSync(join(child.agentDir, "permissions.json"), JSON.stringify(config(permissions)));
      child.fireWatchEvent(child.agentDir, "permissions.json");
    };
    const own = () => JSON.parse(process.env[SESSION_POLICIES_ENV]!)["/s/free"];
    assert.ok(open() > 0);
    assert.equal(isRunning("guard", child.sessionId), true);
    edit({ deny: ["Bash(touch OTHER*)", "Agent(x)"] });
    assert.match(await bash(child, "touch OTHER") ?? "", /Denied by rule/);
    assert.equal(await bash(child, "touch DENIED"), undefined);
    assert.equal(own(), undefined, "its siblings are not limited by it");
    // Its own foreground starts go through: the guard is its own mark.
    assert.equal(await reasonOf(child, "subagent", foreground("other")), undefined);
    assert.equal(own().agentRules.length, 1);
    edit({});
    await settled(() => own().agentRules === undefined);
    assert.equal(own().agentRules, undefined);
    await child.shutdown();
    assert.equal(open(), 0);
    assert.equal(isRunning("guard", child.sessionId), false);
  }, { fakeWatch: true });
});

test("#29 a guard that stands by closes its watchers, and another session's index.ts mark ends with it (RC-f10a5b82737c)", async () => {
  await withChild({}, "free", async (listed) => {
    await withHarness({ required: true, fakeWatch: true, systemPrompt: tag("free"), session: { id: listed.sessionId, file: "/s/free", parent: "/s/parent" } }, async (guard) => {
      await guard.sessionStart();
      assert.ok(guard.fakeWatchHandles!.some(({ closed }) => !closed));
      await guard.agentStart({ customPrompt: tag("free") });
      assert.ok(guard.fakeWatchHandles!.every(({ closed }) => closed));
    });
    await listed.shutdown();
    assert.equal(isRunning("index", listed.sessionId), false);
  }, { required: false });
});

test("#29 random starts below a foreground lead run no looser than without the guard in it (RC-c08bc541f7b0)", async () => {
  let compared = 0;
  for (const scenario of leadScenarios(29, 400)) {
    const before = await leadOutcome(withHarness, scenario, false);
    const now = await leadOutcome(withHarness, scenario, true);
    if (before >= 0) compared++;
    assert.ok(now <= before, `${now}, without the guard ${before}\n${JSON.stringify(scenario, null, 1)}`);
  }
  assert.ok(compared > 100, `${compared} started`);
});
