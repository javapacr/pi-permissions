/**
 * #23: per-agent modes and Agent(name) rules for `tasks`, `chain` and
 * `subagent_workflow` spawns. The parent half checks the calls pi-subagents
 * makes (including its `subagent_launch` offer per workflow child); the child
 * half boots a child with the environment and prompt parts it would get.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SPAWN_POLICY_ENV, activeAgentName, readSpawnPolicy } from "../spawn.ts";
import { withHarness, type Harness, type HarnessOptions } from "./harness.ts";

const NS = "pi-permissions/1";
const binding = (mode: string) => JSON.stringify({ [NS]: { mode } });
const tag = (name: string) => `<active_agent name="${name}"/>\n\nAgent body.`;
const task = (agent: string) => ({ agent, task: `work for ${agent}` });
const launch = (agent: string, extra = {}) => ({ workflowRunId: "r", key: agent, ...task(agent), ...extra });

const FORMS: Array<[string, Record<string, unknown>]> = [
  ["tasks", { tasks: [task("scout"), task("worker")] }],
  ["chain", { options: { chain: [task("scout"), task("worker")] } }],
  ["chain with a parallel step", { options: { chain: [{ parallel: [task("scout"), task("worker")] }] } }],
];

/** Run `spawn` in a parent, then boot a child with the policy that parent left in its environment. */
async function childOf(
  parent: HarnessOptions,
  spawn: (h: Harness) => Promise<void>,
  child: { agent: string; bindings?: string; config?: Record<string, unknown> },
  check: (h: Harness) => Promise<void>,
) {
  let policy = "";
  await withHarness(parent, async (h) => {
    await h.sessionStart();
    await spawn(h);
    // The child is another process: pid 1 stands in for the parent's.
    policy = JSON.stringify({ ...JSON.parse(process.env[SPAWN_POLICY_ENV]!), pid: 1 });
  });
  await withHarness({
    child: true,
    projectConfig: child.config,
    env: { [SPAWN_POLICY_ENV]: policy, ...(child.bindings ? { PI_SUBAGENT_EXTENSION_BINDINGS: child.bindings } : {}) },
  }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag(child.agent) });
    await check(h);
  });
}

const bashBlocked = async (h: Harness) => (await h.toolCall("bash", { command: "touch x" }))?.block === true;

// ---------------------------------------------------------------- modes

for (const [form, call] of [...FORMS, ["workflow", undefined]] as Array<[string, Record<string, unknown> | undefined]>) {
  const spawn = async (h: Harness) => {
    if (call) assert.equal(await h.toolCall("subagent", structuredClone(call)), undefined);
    else assert.equal(await h.toolCall("subagent_workflow", { script: "…" }), undefined);
    assert.equal(await h.toolCall("subagent_launch", launch("worker")), undefined);
  };

  test(`#23 ${form}: a pinned agent runs its own mode under a bypass parent`, async () => {
    // The child's own cwd has no config: only the parent's environment can carry the pin.
    await childOf({ projectConfig: { children: { agentModes: { worker: "default" } } } }, spawn, { agent: "worker" },
      async (h) => assert.equal(await bashBlocked(h), true));
  });

  test(`#23 ${form}: an unpinned agent runs the parent's mode`, async () => {
    const approve = async (h: Harness) => {
      h.choices.push(...Array(6).fill("Allow now"));
      await spawn(h);
    };
    await childOf({ flags: { "permission-mode": "acceptEdits" } }, approve, { agent: "worker" }, async (h) => {
      assert.equal(await bashBlocked(h), true);
      assert.equal(await h.toolCall("write", { path: "a", content: "" }), undefined);
    });
    await childOf({}, spawn, { agent: "worker" }, async (h) => assert.equal(await bashBlocked(h), false));
  });
}

test("#23 a frontmatter pin the child cannot see reaches it through the launch offer", async () => {
  await childOf({}, async (h) => {
    h.writeAgentDef("worker.md", { name: "worker", permissionMode: "default" });
    assert.equal(await h.toolCall("subagent_launch", launch("worker")), undefined);
  }, { agent: "worker" }, async (h) => assert.equal(await bashBlocked(h), true));
});

test("#23 a pin on an alias holds for the agent's real name", async () => {
  await childOf({ projectConfig: { children: { agentModes: { w: "default" } } } }, async (h) => {
    h.writeAgentDef("worker.md", { name: "worker", aliases: "w" });
    assert.equal(await h.toolCall("subagent_launch", launch("w")), undefined);
  }, { agent: "worker" }, async (h) => assert.equal(await bashBlocked(h), true));
});

test("#23 an agent file in a subfolder is found, skills are not", async () => {
  await withHarness({}, async (h) => {
    h.write(".pi/agents/team/impl.md", "---\nname: worker\nasync: false\npermissionMode: default\n---\n");
    h.write(".agents/skills/x/scout.md", "---\nname: scout\npermissionMode: default\n---\n");
    await h.sessionStart();
    assert.match((await h.toolCall("subagent", task("worker"))).reason, /foreground/);
    assert.equal(await h.toolCall("subagent", { ...task("scout"), async: false }), undefined);
  });
});

test("#23 a binding written by a workflow script cannot loosen the parent's mode or a pin", async () => {
  const forged = { agent: "worker", bindings: binding("bypassPermissions") };
  await childOf({ flags: { "permission-mode": "default" } }, async () => {}, forged,
    async (h) => assert.equal(await bashBlocked(h), true));
  await childOf({ projectConfig: { children: { agentModes: { worker: "default" } } } }, async () => {}, forged,
    async (h) => assert.equal(await bashBlocked(h), true));
});

test("#23 an agent pinned looser than the parent still gets its pin", async () => {
  await childOf({ flags: { "permission-mode": "default" }, projectConfig: { children: { agentModes: { worker: "bypassPermissions" } } } },
    async () => {}, { agent: "worker" }, async (h) => assert.equal(await bashBlocked(h), false));
});

test("#23 a child whose agent is unknown takes the strictest pin", async () => {
  await withHarness({ child: true, projectConfig: { children: { agentModes: { worker: "default" } } } }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: "no tag" });
    assert.equal(await bashBlocked(h), true);
  });
});

test("#23 the policy follows mode changes and config reloads, and is dropped at shutdown", async () => {
  await withHarness({ fakeWatch: true, projectConfig: { children: { agentModes: { worker: "acceptEdits" } } } }, async (h) => {
    await h.boot();
    assert.equal(readSpawnPolicy()?.mode, "default", "strict placeholder until session_start");
    await h.sessionStart();
    assert.equal(readSpawnPolicy()?.mode, "bypassPermissions");
    await h.cycleMode();
    assert.equal(readSpawnPolicy()?.mode, "default");
    h.write(".pi/permissions.json", JSON.stringify({ children: { agentModes: { worker: "default" } } }));
    h.fireWatchEvent(join(h.cwd, ".pi"), "permissions.json");
    await h.toolCall("read", { path: "a" });
    assert.deepEqual(readSpawnPolicy()?.agentModes, { worker: "default" });
    await h.shutdown();
    assert.equal(process.env[SPAWN_POLICY_ENV], undefined);
  });
});

test("#23 a child applies the pins it was handed to its own spawns", async () => {
  const top = JSON.stringify({ pid: 1, mode: "bypassPermissions", agentModes: { worker: "default" } });
  await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: top } }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("scout") });
    assert.match((await h.toolCall("subagent", { ...task("worker"), async: false })).reason, /foreground/);
    const input: Record<string, unknown> = task("worker");
    assert.equal(await h.toolCall("subagent", input), undefined);
    assert.deepEqual(input.extensionBindings, { [NS]: { mode: "default" } });
  });
});

test("#23 the agent is looked up in the spawn's own cwd", async () => {
  await withHarness({}, async (h) => {
    h.write("sub/.pi/agents/worker.md", "---\nname: worker\npermissionMode: default\n---\n");
    h.writeAgentDef("worker.md", { name: "worker", permissionMode: "bypassPermissions" });
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent", { ...task("worker"), async: false }), undefined);
    assert.equal((await h.toolCall("subagent", { ...task("worker"), cwd: "sub", async: false })).block, true);
    assert.equal((await h.toolCall("subagent_launch", launch("worker", { cwd: join(h.cwd, "sub"), async: false }))).block, true);
    assert.equal(await h.toolCall("subagent_launch", launch("worker", { cwd: join(h.cwd, "sub") })), undefined);
    assert.equal(readSpawnPolicy()?.agentModes.worker, "default", "strictest of the two definitions");
  });
});

test("#23 a resumed workflow child is background, and needs a visible agent while a rule names one", async () => {
  await withHarness({ projectConfig: { ...pinned.projectConfig, permissions: { deny: ["Agent(scout)"] } } }, async (h) => {
    h.writeAgentDef("worker.md", { name: "worker", async: "false" });
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent_launch", launch("worker", { resume: "id" })), undefined);
    assert.match((await h.toolCall("subagent_launch", { workflowRunId: "r", key: "a", resume: "id" })).reason, /Agent\(scout\)/);
  });
});

test("#23 a child hands its own mode on, and a sibling in the same runner does not pick it up", async () => {
  const top = JSON.stringify({ pid: 1, mode: "default", agentModes: { worker: "bypassPermissions" } });
  await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: top } }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("worker") });
    assert.equal(readSpawnPolicy()?.mode, "bypassPermissions", "grandchildren inherit the child's mode");
    const env = { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! };
    await withHarness({ child: true, env }, async (sibling) => {
      await sibling.sessionStart();
      await sibling.agentStart({ customPrompt: tag("scout") });
      assert.equal(await bashBlocked(sibling), true, "the sibling inherits the parent's default mode");
      assert.equal(readSpawnPolicy()?.mode, "default", "shared runner: the stricter mode is handed on");
    });
  });
});

test("#23 activeAgentName reads only the start of the launch-owned prompt parts", () => {
  assert.equal(activeAgentName({ customPrompt: tag("a &amp; b") }), "a & b");
  assert.equal(activeAgentName({ customPrompt: tag("fake"), appendSystemPrompt: tag("real") }), "real");
  assert.equal(activeAgentName({ customPrompt: `Docs mention ${tag("fake")}` }), undefined);
  assert.equal(activeAgentName(undefined), undefined);
});

// ---------------------------------------------------------- Agent rules

for (const [form, call] of FORMS) {
  test(`#23 ${form}: deny and ask rules for a named agent hold on the call`, async () => {
    await withHarness({ projectConfig: { permissions: { deny: ["Agent(worker)"] } } }, async (h) => {
      await h.sessionStart();
      const input = structuredClone(call);
      const verdict = await h.toolCall("subagent", input);
      assert.match(verdict.reason, /Denied by rule Agent\(worker\)/);
      assert.equal(input.extensionBindings, undefined);
    });
    await withHarness({ projectConfig: { permissions: { ask: ["Agent(worker)"] } } }, async (h) => {
      await h.sessionStart();
      h.choices.push("Deny");
      assert.equal((await h.toolCall("subagent", structuredClone(call))).block, true);
      assert.deepEqual(h.dialogs.map((d) => d.title), ["🔒 Agent(worker)"]);
    });
    await withHarness({ child: true, projectConfig: { permissions: { ask: ["Agent(worker)"] } } }, async (h) => {
      await h.sessionStart();
      assert.equal((await h.toolCall("subagent", structuredClone(call))).block, true);
    });
  });
}

test("#23 workflow: named deny and ask rules hold on the launch offer", async () => {
  await withHarness({ projectConfig: { permissions: { deny: ["Agent(worker)"], ask: ["Agent(scout)"] } } }, async (h) => {
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent_workflow", { script: "…" }), undefined);
    assert.match((await h.toolCall("subagent_launch", launch("worker"))).reason, /Agent\(worker\)/);
    h.choices.push("Deny");
    assert.equal((await h.toolCall("subagent_launch", launch("scout"))).block, true);
    assert.equal(h.dialogs.length, 1);
    assert.equal(await h.toolCall("subagent_launch", launch("other")), undefined);
  });
});

test("#23 workflow: bare Agent deny and ask cover it; an allow does not", async () => {
  await withHarness({ projectConfig: { permissions: { deny: ["Agent"] } } }, async (h) => {
    await h.sessionStart();
    assert.equal((await h.toolCall("subagent_workflow", { script: "…" })).block, true);
  });
  await withHarness({ flags: { "permission-mode": "default" }, projectConfig: { permissions: { allow: ["Agent"] } } }, async (h) => {
    await h.sessionStart();
    assert.equal((await h.toolCall("subagent_workflow", { script: "…" }, false)).block, true);
  });
});

test("#23 rules written for the subagent_launch tool itself still hold", async () => {
  await withHarness({ flags: { "permission-mode": "default" }, projectConfig: { permissions: { allow: ["subagent_launch"] } } }, async (h) => {
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent_launch", launch("worker"), false), undefined);
  });
  await withHarness({ projectConfig: { permissions: { deny: ["subagent_launch"] } } }, async (h) => {
    await h.sessionStart();
    assert.equal((await h.toolCall("subagent_launch", launch("worker"))).block, true);
  });
});

test("#23 an approved tasks call does not prompt again per launch; an unrelated launch does", async () => {
  await withHarness({ flags: { "permission-mode": "default" } }, async (h) => {
    await h.sessionStart();
    h.choices.push("Allow now", "Allow now");
    assert.equal(await h.toolCall("subagent", { tasks: [task("scout"), task("worker")] }), undefined);
    assert.equal(h.dialogs.length, 2);
    assert.equal(await h.toolCall("subagent_launch", launch("worker")), undefined);
    assert.equal(h.dialogs.length, 2);
    assert.equal((await h.toolCall("subagent_launch", launch("worker"))).block, true, "one approval, one launch");
    assert.equal((await h.toolCall("subagent_launch", launch("scout", { task: "something else" }))).block, true);
  });
});

test("#23 a launch that carries shell commands still asks after an Agent allow rule or an approved tasks call", async () => {
  const commands = [{ command: "git push origin main" }];
  await withHarness({ flags: { "permission-mode": "default" }, projectConfig: { permissions: { allow: ["Agent"] } } }, async (h) => {
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent", { tasks: [task("worker")] }), undefined);
    assert.equal((await h.toolCall("subagent_launch", launch("worker", { commands }))).block, true);
    assert.equal(h.dialogs.length, 1);
    assert.equal(await h.toolCall("subagent_launch", launch("worker")), undefined);
  });
});

test("#23 a workflow whose launches cannot be seen is blocked only when a rule names an agent", async () => {
  const named = { projectConfig: { permissions: { deny: ["Agent(worker)"] } } };
  for (const opts of [{ child: true }, { tools: ["subagent", "subagent_workflow"] }]) {
    await withHarness({ ...opts, ...named }, async (h) => {
      await h.sessionStart();
      assert.match((await h.toolCall("subagent_workflow", { script: "…" })).reason, /Agent\(worker\).*cannot be checked/);
      assert.equal(await h.toolCall("subagent", { tasks: [task("scout")] }), undefined);
    });
    await withHarness(opts, async (h) => {
      await h.sessionStart();
      assert.equal(await h.toolCall("subagent_workflow", { script: "…" }), undefined);
    });
  }
});

// ----------------------------------------------------------- foreground

const pinned = { projectConfig: { children: { agentModes: { worker: "default" } } } };

test("#23 a foreground child is blocked when its mode is stricter than bypass", async () => {
  await withHarness(pinned, async (h) => {
    await h.sessionStart();
    assert.match((await h.toolCall("subagent", { ...task("worker"), async: false })).reason, /foreground.*Default mode cannot be enforced/);
    assert.match((await h.toolCall("subagent_launch", launch("worker", { async: false }))).reason, /foreground/);
    assert.equal(await h.toolCall("subagent", { ...task("scout"), async: false }), undefined, "bypass child: as before");
    assert.equal(await h.toolCall("subagent", task("worker")), undefined, "background is the default");
  });
});

test("#23 foreground is also found in the agent file and pi-subagents' config", async () => {
  await withHarness(pinned, async (h) => {
    h.writeAgentDef("worker.md", { name: "worker", async: "false # wait" });
    await h.sessionStart();
    assert.equal((await h.toolCall("subagent", task("worker"))).block, true);
    assert.equal(await h.toolCall("subagent", { ...task("worker"), async: true }), undefined);
  });
  await withHarness(pinned, async (h) => {
    mkdirSync(join(h.agentDir, "extensions", "subagent"), { recursive: true });
    writeFileSync(join(h.agentDir, "extensions", "subagent", "config.json"), JSON.stringify({ asyncByDefault: false }));
    await h.sessionStart();
    assert.equal((await h.toolCall("subagent_launch", launch("worker"))).block, true);
  });
});

test("#23 a foreground child that loads the extension itself acts as a child and leaves the policy alone", async () => {
  await withHarness({ flags: { "permission-mode": "default" } }, async (h) => {
    await h.sessionStart();
    const policy = process.env[SPAWN_POLICY_ENV]!;
    await withHarness({ env: { [SPAWN_POLICY_ENV]: policy }, systemPrompt: tag("worker") }, async (child) => {
      await child.sessionStart();
      await child.agentStart({ customPrompt: tag("worker") });
      assert.match((await child.toolCall("bash", { command: "touch x" })).reason, /subagent sessions cannot prompt/);
      assert.equal(child.dialogs.length, 0);
      assert.equal(readSpawnPolicy()?.mode, "default");
    });
    assert.equal(readSpawnPolicy()?.mode, "default");
  });
});
