/** #29: the extension loads itself into every local child, and `Agent` rules hold there for starts no tool call showed the parent. */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GUARD_FILE } from "../required.ts";
import { SESSION_POLICIES_ENV, SPAWN_POLICY_ENV, readSpawnPolicy } from "../spawn.ts";
import { registerRequiredChildExtensions, registry } from "./fixtures/pi-subagents/required-child-extensions.ts";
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
    await settled(() => readSpawnPolicy()?.mode === bypass);
    assert.deepEqual(readSpawnPolicy()?.agentRules?.map(({ spec }) => spec), ["Agent(w)"]);
    assert.ok(JSON.parse(process.env[SESSION_POLICIES_ENV]!)["/s/late"]);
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
    assert.match(h.notifications[0]?.message ?? "", /not come from a package named pi-subagents/);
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
  await withHarness({ child: true, unguarded: true }, async (h) => {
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
