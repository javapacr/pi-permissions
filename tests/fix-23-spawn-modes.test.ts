/**
 * #23: per-agent modes and Agent(name) rules for `tasks`, `chain` and
 * `subagent_workflow` spawns. The parent half checks the calls pi-subagents
 * makes (including its `subagent_launch` offer per workflow child); the child
 * half boots a child with the environment and prompt parts it would get.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  child: { agent: string; bindings?: string; config?: Record<string, unknown>; userConfig?: Record<string, unknown> },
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
    userConfig: child.userConfig ?? parent.userConfig,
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
    h.write(".pi/agents/team/impl.md", "---\nname: worker\ndescription: d\nasync: false\npermissionMode: default\n---\n");
    h.write(".agents/skills/x/scout.md", "---\nname: scout\ndescription: d\npermissionMode: default\n---\n");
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
  await childOf({ flags: { "permission-mode": "default" }, userConfig: { children: { agentModes: { worker: "bypassPermissions" } } } },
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
    assert.deepEqual(input.extensionBindings, { [NS]: { mode: "default", agents: { worker: "default" } } });
  });
});

test("#23 the agent is looked up in the spawn's own cwd", async () => {
  await withHarness({}, async (h) => {
    h.write("sub/.pi/agents/worker.md", "---\nname: worker\ndescription: d\npermissionMode: default\n---\n");
    h.writeAgentDef("worker.md", { name: "worker", permissionMode: "bypassPermissions" });
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent", { ...task("worker"), async: false }), undefined);
    assert.equal((await h.toolCall("subagent", { ...task("worker"), cwd: "sub", async: false })).block, true);
    assert.equal((await h.toolCall("subagent_launch", launch("worker", { cwd: join(h.cwd, "sub"), async: false }))).block, true);
    assert.equal(await h.toolCall("subagent_launch", launch("worker", { cwd: join(h.cwd, "sub") })), undefined);
    assert.equal(await h.toolCall("subagent_launch", launch("worker")), undefined);
    assert.equal(readSpawnPolicy()?.spawnedModes?.worker, "default", "strictest of the two definitions, whatever the order");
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
  const userConfig = { children: { agentModes: { worker: "bypassPermissions" } } };
  await withHarness({ child: true, userConfig, env: { [SPAWN_POLICY_ENV]: top } }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("worker") });
    assert.equal(readSpawnPolicy()?.mode, "bypassPermissions", "grandchildren inherit the child's mode");
    const env = { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! };
    await withHarness({ child: true, userConfig, env }, async (sibling) => {
      await sibling.sessionStart();
      await sibling.agentStart({ customPrompt: tag("scout") });
      assert.equal(await bashBlocked(sibling), true, "the sibling inherits the parent's default mode");
      assert.equal(readSpawnPolicy()?.mode, "default", "shared runner: the stricter mode is handed on");
      const after = { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! };
      await withHarness({ child: true, userConfig, env: after }, async (third) => {
        await third.sessionStart();
        await third.agentStart({ customPrompt: tag("worker") });
        assert.equal(await bashBlocked(third), false, "its own pin");
        assert.equal(readSpawnPolicy()?.mode, "default", "but the strict sibling's mode is still handed on");
      });
    });
  });
});

test("#23 activeAgentName reads only the start of the launch-owned prompt parts", () => {
  assert.equal(activeAgentName({ customPrompt: tag("a &amp; b") }), "a & b");
  assert.equal(activeAgentName({ customPrompt: tag("fake"), appendSystemPrompt: tag("real") }), "real");
  assert.equal(activeAgentName({ customPrompt: `Docs mention ${tag("fake")}` }), undefined);
  assert.equal(activeAgentName(undefined), undefined);
});

const agentFile = (fields: string) => `---\n${fields}\ndescription: d\n---\n`;
/** The mode this parent hands a single-agent spawn. */
const spawnMode = async (h: Harness, agent: string) => {
  const input: Record<string, unknown> = { ...task(agent), async: true };
  assert.equal(await h.toolCall("subagent", input), undefined);
  return (input.extensionBindings as Record<string, { mode: string }>)[NS]!.mode;
};
/** Boot `scout` with the policy `parent` leaves, and return the mode it hands its own `worker`. */
async function nestedMode(parent: HarnessOptions, spawn: (h: Harness) => Promise<void>, workerFile?: string, folder: "project" | "user" = "project") {
  let mode = "";
  await childOf(parent, spawn, { agent: "scout", config: { permissions: { allow: ["Agent"] } } }, async (h) => {
    if (workerFile && folder === "user") h.writeUserAgent("worker.md", workerFile);
    else if (workerFile) h.write(".pi/agents/worker.md", workerFile);
    mode = await spawnMode(h, "worker");
  });
  return mode;
}

test("#23 a record of an agent the parent started does not reach its grandchildren", async () => {
  const scoutPinned = { projectConfig: { children: { agentModes: { scout: "default" } } } };
  const spawn = async (h: Harness) => {
    await h.toolCall("subagent", { tasks: [task("worker"), task("scout")] });
    assert.deepEqual(readSpawnPolicy()?.spawnedModes, { scout: "default", worker: "bypassPermissions" });
  };
  assert.equal(await nestedMode(scoutPinned, spawn), "default");
});

test("#23 a mode recorded for one project's agent cannot loosen another project's agent of that name", async () => {
  for (const pin of ["bypassPermissions", "acceptEdits", undefined]) {
    const spawn = async (h: Harness) => {
      h.writeAgentDef("worker.md", { name: "worker", ...(pin ? { permissionMode: pin } : {}) });
      assert.equal(await h.toolCall("subagent", task("worker")), undefined);
    };
    assert.equal(await nestedMode({}, spawn, agentFile("name: worker\npermissionMode: default")), "default", `own pin, recorded ${pin}`);
    const strictScout = { projectConfig: { children: { agentModes: { scout: "default" } } } };
    assert.equal(await nestedMode(strictScout, spawn, agentFile("name: worker")), "default", `no pin, recorded ${pin}`);
    assert.equal(await nestedMode(strictScout, spawn), "default", `file not visible, recorded ${pin}`);
  }
});

test("#23 a pinned agent whose file the child cannot see keeps its pin, looser ones included", async () => {
  await childOf({ flags: { "permission-mode": "acceptEdits" }, projectConfig: { permissions: { allow: ["subagent_launch"] } } }, async (h) => {
    h.writeUserAgent("worker.md", agentFile("name: worker\npermissionMode: bypassPermissions"));
    assert.equal(await h.toolCall("subagent_launch", launch("worker")), undefined);
  }, { agent: "worker" }, async (h) => assert.equal(await bashBlocked(h), false));
});

test("#23 an agent pinned looser than its parent keeps that pin, whatever was started before", async () => {
  const pinnedFile = agentFile("name: worker\naliases: reviewer\npermissionMode: bypassPermissions");
  const parent = { flags: { "permission-mode": "default" }, projectConfig: { permissions: { allow: ["Agent"] } } };
  const spawn = async (h: Harness) => {
    h.writeUserAgent("worker.md", pinnedFile);
    h.write(".pi/agents/reviewer.md", agentFile("name: reviewer\npermissionMode: default"));
    for (const agent of ["reviewer", "worker", "scout"]) assert.equal(await h.toolCall("subagent", task(agent)), undefined);
  };
  assert.equal(await nestedMode(parent, spawn, pinnedFile, "user"), "bypassPermissions", "started by a strict child");
  for (const visible of [true, false]) {
    await childOf(parent, spawn, { agent: "worker" }, async (h) => {
      if (visible) h.writeUserAgent("worker.md", pinnedFile);
      await h.agentStart({ customPrompt: tag("worker") });
      assert.equal(await bashBlocked(h), false, `started by the parent, file visible: ${visible}`);
    });
  }
});

test("#23 a child does not take another agent's file for its own", async () => {
  const others = ["name: reviewer\naliases: worker", "name: worker\npackage: team"];
  for (const other of others) {
    for (const [pin, agentModes] of [["\npermissionMode: bypassPermissions", {}], ["", { reviewer: "bypassPermissions", "team.worker": "bypassPermissions" }]] as const) {
      await childOf({ userConfig: { children: { agentModes } } }, async (h) => {
        h.writeAgentDef("worker.md", { name: "worker", permissionMode: "default" });
        assert.equal(await h.toolCall("subagent", { ...task("worker"), worktree: true }), undefined);
      }, { agent: "worker" }, async (h) => {
        h.writeUserAgent("r.md", agentFile(other + pin));
        await h.agentStart({ customPrompt: tag("worker") });
        assert.equal(await bashBlocked(h), true, other + pin);
      });
    }
  }
});

test("#23 an edited permissionMode counts from the next start", async () => {
  await withHarness({}, async (h) => {
    await h.sessionStart();
    const record = async (pin?: string) => {
      h.writeAgentDef("worker.md", { name: "worker", ...(pin ? { permissionMode: pin } : {}) });
      assert.equal(await h.toolCall("subagent", task("worker")), undefined);
      return readSpawnPolicy()?.spawnedModes;
    };
    assert.deepEqual(await record("default"), { worker: "default" });
    assert.deepEqual(await record("bypassPermissions"), { worker: "bypassPermissions" });
    assert.deepEqual(await record("acceptEdits"), { worker: "acceptEdits" });
    assert.deepEqual(await record(), { worker: "bypassPermissions" }, "no pin: the parent's mode");
  });
});

test("#23 an edit that moves an agent to another file counts from the next start, in a child too", async () => {
  for (const child of [false, true]) {
    const env = { [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, mode: "default", agentModes: {} }) };
    await withHarness({ child, ...(child ? { env } : { flags: { "permission-mode": "default" } }), projectConfig: { permissions: { allow: ["Agent"] } } }, async (h) => {
      const start = async () => {
        assert.equal(await h.toolCall("subagent", task("worker")), undefined);
        return readSpawnPolicy()?.spawnedModes?.worker;
      };
      await h.sessionStart();
      if (child) await h.agentStart({ customPrompt: tag("scout") });
      assert.equal(await start(), "default", "no file");
      h.writeUserAgent("worker.md", agentFile("name: worker\npermissionMode: bypassPermissions"));
      assert.equal(await start(), "bypassPermissions", "a new user file");
      h.writeUserAgent("worker.md", agentFile("name: other"));
      assert.equal(await start(), "default", "file gone");
      h.writeUserAgent("moved.md", agentFile("name: worker\npermissionMode: bypassPermissions"));
      assert.equal(await start(), "bypassPermissions", "renamed file");
    });
  }
});

test("#23 what a child finds in its own directory cannot loosen the mode its parent gave it", async () => {
  const allow = { permissions: { allow: ["Agent"] } };
  const loose = agentFile("name: worker\npermissionMode: bypassPermissions");
  const cases: Array<[string, HarnessOptions, string | undefined, string, Record<string, unknown>?]> = [
    ["an older agent file", { flags: { "permission-mode": "default" }, projectConfig: allow }, agentFile("name: worker"), loose],
    ["an older config", { flags: { "permission-mode": "default" }, projectConfig: allow }, undefined, "", { worker: "bypassPermissions" }],
    ["a config entry against the parent's file", {}, agentFile("name: worker\npermissionMode: default"), "", { worker: "bypassPermissions" }],
    ["an alias only the parent can resolve", { userConfig: { children: { agentModes: { worker: "bypassPermissions", w: "default" } } } }, agentFile("name: worker\naliases: w"), ""],
  ];
  for (const [label, parent, parentFile, childFile, agentModes] of cases) {
    await childOf(parent, async (h) => {
      if (parentFile) h.write(".pi/agents/worker.md", parentFile);
      assert.equal(await h.toolCall("subagent", { ...task("worker"), worktree: true }), undefined);
    }, { agent: "worker", ...(agentModes ? { userConfig: { children: { agentModes } } } : {}) }, async (h) => {
      if (childFile) h.writeUserAgent("worker.md", childFile);
      await h.agentStart({ customPrompt: tag("worker") });
      assert.equal(await bashBlocked(h), true, label);
    });
  }
});

test("#23 an entry for an alias tightens the user's own agent too", async () => {
  await withHarness({ userConfig: { permissions: { allow: ["Agent"] }, children: { agentModes: { worker: "bypassPermissions", w: "default" } } } }, async (h) => {
    h.writeUserAgent("worker.md", agentFile("name: worker\naliases: w"));
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent", task("worker")), undefined);
    assert.equal(readSpawnPolicy()?.spawnedModes?.worker, "default");
  });
});

test("#23 a packaged agent started by its short name is recorded under its full name", async () => {
  await withHarness({}, async (h) => {
    h.write(".pi/agents/w.md", agentFile("name: worker\npackage: team\npermissionMode: default"));
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent", task("worker")), undefined);
    assert.deepEqual(readSpawnPolicy()?.spawnedModes, { "team.worker": "default" });
  });
});

test("#23 a looser sibling in the same runner does not loosen another child's agents", async () => {
  const top = JSON.stringify({ pid: 1, mode: "bypassPermissions", agentModes: { strict: "default" } });
  const allow = { permissions: { allow: ["Agent"] } };
  await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: top }, projectConfig: { ...allow, children: { agentModes: { helper: "bypassPermissions" } } } }, async (first) => {
    first.writeAgentDef("worker.md", { name: "worker", permissionMode: "bypassPermissions" });
    await first.sessionStart();
    await first.agentStart({ customPrompt: tag("loose") });
    assert.equal(await first.toolCall("subagent", task("worker")), undefined);
    await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! }, projectConfig: allow }, async (second) => {
      await second.sessionStart();
      await second.agentStart({ customPrompt: tag("strict") });
      const { mode, agentModes, spawnedModes } = readSpawnPolicy()!;
      assert.deepEqual({ mode, agentModes, spawnedModes }, {
        mode: "default", agentModes: { strict: "default", helper: "default" }, spawnedModes: { worker: "default" },
      });
      for (const agent of ["worker", "other"]) assert.equal(await first.toolCall("subagent", task(agent)), undefined);
      const later = readSpawnPolicy()!;
      assert.deepEqual([later.mode, later.spawnedModes], ["default", { worker: "default", other: "default" }], "also when the looser one publishes again");
    });
  });
});

test("#23 a foreground child that loads the extension does not loosen its parent's policy", async () => {
  const userConfig = { permissions: { allow: ["Agent"] }, children: { agentModes: { loose: "bypassPermissions" } } };
  await withHarness({ flags: { "permission-mode": "default" }, userConfig }, async (h) => {
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent", { ...task("loose"), async: false }), undefined);
    await withHarness({ userConfig, env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! }, systemPrompt: tag("loose") }, async (child) => {
      await child.sessionStart();
      await child.agentStart({ customPrompt: tag("loose") });
      for (const agent of ["a", "b"]) assert.equal(await child.toolCall("subagent", task(agent)), undefined);
      assert.equal(readSpawnPolicy()?.mode, "default");
    });
  });
});

test("#23 a child that cannot see its file still honours a stricter inherited mode", async () => {
  const policy = JSON.stringify({ pid: 1, mode: "bypassPermissions", agentModes: {}, spawnedModes: { worker: "bypassPermissions" } });
  await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: policy, PI_SUBAGENT_EXTENSION_BINDINGS: binding("default") } }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("worker") });
    assert.equal(await bashBlocked(h), true);
  });
});

test("#23 a resumed child is held to the mode its first start resolved, without any record", async () => {
  const loose = agentFile("name: worker\npermissionMode: bypassPermissions");
  for (const call of [task("worker"), { tasks: [task("worker"), task("scout")] }, { options: { chain: [task("worker")] } }]) {
    let bindings = "";
    await withHarness({ flags: { "permission-mode": "default" }, projectConfig: { permissions: { allow: ["Agent"] } } }, async (h) => {
      h.write(".pi/agents/worker.md", agentFile("name: worker"));
      await h.sessionStart();
      const input: Record<string, unknown> = structuredClone(call);
      assert.equal(await h.toolCall("subagent", input), undefined);
      bindings = JSON.stringify(input.extensionBindings);
    });
    const policy = JSON.stringify({ pid: 1, mode: "default", agentModes: {}, spawnedModes: {} });
    for (const name of ["worker", undefined]) {
      await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: policy, PI_SUBAGENT_EXTENSION_BINDINGS: bindings } }, async (h) => {
        h.writeUserAgent("worker.md", loose);
        await h.sessionStart();
        await h.agentStart({ customPrompt: name ? tag(name) : "no tag" });
        assert.equal(await bashBlocked(h), true, `${Object.keys(call)} ${name}`);
      });
    }
  }
});

test("#23 the modes in a binding only tighten, without a tag too", async () => {
  for (const [parent, bound, name, blocked] of [
    ["default", "bypassPermissions", "worker", true],
    ["bypassPermissions", "default", undefined, true],
    ["bypassPermissions", "default", "scout", false],
  ] as const) {
    const env = {
      [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, mode: parent, agentModes: {} }),
      PI_SUBAGENT_EXTENSION_BINDINGS: JSON.stringify({ [NS]: { mode: parent, agents: { worker: bound } } }),
    };
    await withHarness({ child: true, env }, async (h) => {
      await h.sessionStart();
      await h.agentStart({ customPrompt: name ? tag(name) : "no tag" });
      assert.equal(await bashBlocked(h), blocked, `${parent} ${bound} ${name}`);
    });
  }
});

test("#23 a start that was refused is not recorded", async () => {
  await withHarness({ flags: { "permission-mode": "default" } }, async (h) => {
    await h.sessionStart();
    h.choices.push("Deny");
    assert.equal((await h.toolCall("subagent", task("worker"))).block, true);
    assert.match((await h.toolCall("subagent", { ...task("worker"), async: false })).reason, /foreground/);
    assert.deepEqual(readSpawnPolicy()?.spawnedModes, {});
  });
});

test("#23 a lone child hands looser config pins on", async () => {
  const policy = JSON.stringify({ pid: 1, mode: "default", agentModes: { worker: "bypassPermissions" } });
  await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: policy } }, async (h) => {
    await h.sessionStart();
    for (let i = 0; i < 2; i++) await h.agentStart({ customPrompt: tag("scout") });
    assert.equal(readSpawnPolicy()?.agentModes.worker, "bypassPermissions");
  });
});

test("#23 a removed worktree does not tighten later starts", async () => {
  await withHarness({ flags: { "permission-mode": "default" }, projectConfig: { permissions: { allow: ["Agent"] } } }, async (h) => {
    const outer = mkdtempSync(join(h.home, "outer-"));
    const tree = join(outer, "wt");
    mkdirSync(tree);
    h.writeUserAgent("worker.md", agentFile("name: worker\npermissionMode: bypassPermissions"));
    // Outside the worktree, so only its missing folder can end the record's effect.
    mkdirSync(join(outer, ".pi", "agents"), { recursive: true });
    writeFileSync(join(outer, ".pi", "agents", "worker.md"), agentFile("name: worker\npermissionMode: default"));
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent", { ...task("worker"), cwd: tree }), undefined);
    assert.equal(readSpawnPolicy()?.spawnedModes?.worker, "default");
    rmSync(tree, { recursive: true });
    assert.equal(await h.toolCall("subagent", task("worker")), undefined);
    assert.equal(readSpawnPolicy()?.spawnedModes?.worker, "bypassPermissions");
  });
});

test("#23 a child without a record, a tag or a plain name stays strict", async () => {
  const policy = (extra: object) => ({ [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, mode: "default", agentModes: {}, ...extra }) });
  await withHarness({ child: true, env: policy({}) }, async (h) => {
    h.writeUserAgent("r.md", agentFile("name: reviewer\naliases: worker\npermissionMode: bypassPermissions"));
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("worker") });
    assert.equal(await bashBlocked(h), true, "another agent's alias");
  });
  await withHarness({ child: true, env: policy({ mode: "bypassPermissions", spawnedModes: { worker: "default" } }) }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: "no tag" });
    assert.equal(await bashBlocked(h), true, "no tag: might be the recorded worker");
  });
  await withHarness({ child: true, env: policy({ agentModes: { scout: "default" }, spawnedModes: { worker: "bypassPermissions" } }) }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: "no tag" });
    assert.equal(await bashBlocked(h), true, "no tag: might not be the recorded worker");
  });
  await withHarness({ child: true, env: policy({}) }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("constructor") });
    assert.equal(readSpawnPolicy()?.mode, "default", "an Object.prototype name");
  });
});

test("#23 the stricter of a child's own file and its recorded mode counts", async () => {
  const policy = (mode: string, recorded: string) => JSON.stringify({ pid: 1, mode, agentModes: {}, spawnedModes: { worker: recorded } });
  for (const [mode, recorded, fields] of [
    ["bypassPermissions", "bypassPermissions", "name: worker\npermissionMode: default"],
    ["default", "bypassPermissions", "name: worker"],
  ] as const) {
    await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: policy(mode, recorded) } }, async (h) => {
      h.write(".pi/agents/worker.md", agentFile(fields));
      await h.sessionStart();
      await h.agentStart({ customPrompt: tag("worker") });
      assert.equal(await bashBlocked(h), true, fields);
    });
  }
});

test("#23 a sibling in the same runner gets what the parent handed down, not the first child's modes", async () => {
  const top = JSON.stringify({ pid: 1, mode: "bypassPermissions", agentModes: { scout: "default" }, spawnedModes: { worker: "default" } });
  await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: top }, projectConfig: { children: { agentModes: { lead: "default", worker: "bypassPermissions" } } } }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("first") });
    for (const [agent, blocked] of [["worker", true], ["scout", true], ["lead", false]] as const) {
      await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! } }, async (sibling) => {
        await sibling.sessionStart();
        await sibling.agentStart({ customPrompt: tag(agent) });
        assert.equal(await bashBlocked(sibling), blocked, agent);
      });
    }
  });
});

test("#23 a recorded mode tightens the agent file a child sees", async () => {
  await childOf({}, async (h) => {
    h.writeAgentDef("worker.md", { name: "worker", permissionMode: "default" });
    assert.equal(await h.toolCall("subagent_launch", launch("worker")), undefined);
  }, { agent: "worker" }, async (h) => {
    for (const fields of ["name: worker", "name: worker\npermissionMode: bypassPermissions"]) {
      h.write(".pi/agents/worker.md", agentFile(fields));
      await h.agentStart({ customPrompt: tag("worker") });
      assert.equal(await bashBlocked(h), true, fields);
    }
  });
});

test("#23 a child hands down what it resolved itself, not its parent's looser modes", async () => {
  const top = JSON.stringify({ pid: 1, mode: "bypassPermissions", agentModes: { helper: "bypassPermissions" }, spawnedModes: { worker: "bypassPermissions" } });
  await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: top }, projectConfig: { children: { agentModes: { helper: "default" } } } }, async (h) => {
    h.writeAgentDef("worker.md", { name: "worker", permissionMode: "default" });
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("scout") });
    assert.deepEqual(readSpawnPolicy()?.spawnedModes, {}, "the parent's records stop here");
    assert.equal(readSpawnPolicy()?.agentModes.helper, "default", "strictest config entry");
    assert.equal(await h.toolCall("subagent", { tasks: [task("worker")], worktree: true }), undefined);
    assert.deepEqual(readSpawnPolicy()?.spawnedModes, { worker: "default" });
  });
});

test("#23 the agent file is the one pi-subagents runs", async () => {
  const pin = "permissionMode: default";
  const cases: Array<[string, Record<string, string>, string, string, Record<string, unknown>?]> = [
    ["notes named like the agent", { ".pi/agents/docs/worker.md": "Just notes.", ".pi/agents/impl.md": agentFile(`name: worker\n${pin}`) }, "worker", "default"],
    ["a file without a description", { ".pi/agents/a.md": "---\nname: worker\n---\n", ".pi/agents/b.md": agentFile(`name: worker\n${pin}`), ".pi/agents/c.md": "---\nname: worker\n---\n" }, "worker", "default"],
    ["a block description", { ".pi/agents/a.md": `---\nname: worker\ndescription:\n  text\n${pin}\n---\n` }, "worker", "default"],
    ["another agent's file name", { ".pi/agents/a/worker.md": agentFile("name: lead"), ".pi/agents/z.md": agentFile(`name: worker\n${pin}`) }, "worker", "default"],
    ["a name beats an alias in a nearer dir", { ".pi/agents/a.md": agentFile("name: lead\naliases: worker"), ".agents/worker.md": agentFile(`name: worker\n${pin}`) }, "worker", "default"],
    ["config for a file name", { ".pi/agents/worker.md": agentFile(`name: helper\n${pin}`) }, "helper", "default", { worker: "bypassPermissions" }],
    ["the last file of a dir wins", { ".pi/agents/a.md": agentFile("name: worker"), ".pi/agents/b.md": agentFile(`name: worker\n${pin}`) }, "worker", "default"],
    ["files of a dir in locale order", { ".pi/agents/worker.md": agentFile(`name: worker\n${pin}`), ".pi/agents/worker_old.md": agentFile("name: worker"), ".pi/agents/z.MD": agentFile("name: worker") }, "worker", "default"],
    ["a block description after a gap", { ".pi/agents/a.md": `---\nname: worker\ndescription:\n\n# note\n  text\n${pin}\n---\n` }, "worker", "default"],
    ["an empty block description", { ".pi/agents/a.md": agentFile(`name: worker\n${pin}`), ".pi/agents/b.md": "---\nname: worker\ndescription: >\nmodel: x\n---\n" }, "worker", "default"],
    ["an invalid package", { ".pi/agents/a.md": agentFile(`name: worker\n${pin}`), ".pi/agents/b.md": agentFile("name: worker\npackage: '!'") }, "worker", "default"],
    ["an empty description", { ".pi/agents/a.md": agentFile(`name: worker\n${pin}`), ".pi/agents/b.md": "---\nname: worker\ndescription:\n---\n" }, "worker", "default"],
    ["a dot folder and a folder named like a file", { ".pi/agents/.team/a.md": agentFile(`name: worker\n${pin}`), ".pi/agents/x.md/b.md": agentFile(`name: lead\n${pin}`) }, "worker", "default"],
    ["a folder named like a file", { ".pi/agents/x.md/b.md": agentFile(`name: lead\n${pin}`) }, "lead", "default"],
    ["a package name as pi-subagents spells it", { ".pi/agents/a.md": agentFile(`name: worker\npackage: My Team\n${pin}`) }, "my-team.worker", "default"],
    ["nested repositories are skipped", { ".pi/agents/repo/.git": "", ".pi/agents/repo/z.md": agentFile("name: worker"), ".pi/agents/a.md": agentFile(`name: worker\n${pin}`) }, "worker", "default"],
  ];
  for (const [label, files, agent, expected, agentModes] of cases) {
    await withHarness({ projectConfig: { children: { agentModes: agentModes ?? {} } } }, async (h) => {
      for (const [file, content] of Object.entries(files)) h.write(file, content);
      await h.sessionStart();
      assert.equal(await spawnMode(h, agent), expected, label);
    });
  }
});

test("#23 project agents come from the one project root pi-subagents uses", async () => {
  await withHarness({}, async (h) => {
    h.write(".pi/agents/w.md", agentFile("name: w"));
    h.write("sub/.pi/agents/lead.md", agentFile("name: lead\naliases: w\npermissionMode: default"));
    const mode = async () => {
      const input: Record<string, unknown> = { ...task("w"), cwd: "sub/deep" };
      assert.equal(await h.toolCall("subagent", input), undefined);
      return (input.extensionBindings as Record<string, { mode: string }>)[NS]!.mode;
    };
    await h.sessionStart();
    assert.equal(await mode(), "default", "the nearest project only");
    h.write(".git", "");
    h.write("sub/.pi/settings.json", JSON.stringify({ subagents: { projectRootResolution: "git-root" } }));
    assert.equal(await mode(), "bypassPermissions", "the git root when the project asks for it");
    h.write("sub/.pi/settings.json", JSON.stringify({ subagents: { projectRootResolution: "nearest" } }));
    assert.equal(await mode(), "default");
  });
});

test("#23 a looping symlink does not hide the other agent files", async () => {
  await withHarness({}, async (h) => {
    h.write(".pi/agents/x.md", agentFile("name: worker\npermissionMode: default"));
    symlinkSync("loop", join(h.cwd, ".pi/agents/loop"));
    await h.sessionStart();
    assert.equal(await spawnMode(h, "worker"), "default");
  });
});

test("#23 a child's mode stays as it was when its agent file is edited while it runs", async () => {
  await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, mode: "bypassPermissions", agentModes: {} }) } }, async (h) => {
    h.writeAgentDef("worker.md", { name: "worker", permissionMode: "acceptEdits" });
    await h.sessionStart();
    for (const pin of ["acceptEdits", "bypassPermissions"]) {
      h.writeAgentDef("worker.md", { name: "worker", permissionMode: pin });
      await h.agentStart({ customPrompt: tag("worker") });
      assert.equal(await bashBlocked(h), true, pin);
    }
  });
});

test("#23 an entry for a short name loosens only the agent that was started by it", async () => {
  const packaged = (name: string) => agentFile(`name: worker\npackage: ${name}\npermissionMode: default`);
  const config = { children: { agentModes: { worker: "bypassPermissions" } } };
  const runs = async (h: Harness, agent: string) => {
    await h.agentStart({ customPrompt: tag(agent) });
    return !(await bashBlocked(h));
  };
  for (const agent of ["one.worker", "two.worker"]) {
    await childOf({ projectConfig: config }, async (h) => {
      h.write(".pi/agents/w.md", packaged("two"));
      assert.equal(await h.toolCall("subagent", task("worker")), undefined);
      assert.deepEqual(readSpawnPolicy()?.startedAs, { "two.worker": ["worker"] });
    }, { agent }, async (h) => {
      h.write(".pi/agents/w.md", packaged(agent.slice(0, 3)));
      await h.agentStart({ customPrompt: tag("other") });
      assert.equal(await runs(h, agent), agent === "two.worker", agent);
    });
  }
  // A child hands on the names it used itself.
  await withHarness({ child: true, projectConfig: config }, async (h) => {
    h.write(".pi/agents/w.md", packaged("two"));
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("lead") });
    assert.equal(await h.toolCall("subagent", task("worker")), undefined);
    assert.deepEqual(readSpawnPolicy()?.startedAs, { "two.worker": ["worker"] });
  });
});

test("#23 a removed mode in a file named like the agent is still explained in the child", async () => {
  await withHarness({ child: true, env: { PI_SUBAGENT_CHILD_AGENT: "worker" } }, async (h) => {
    h.write(".pi/agents/worker.md", "---\npermissionMode: production-support\n---\n");
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag("worker") });
    assert.match((await h.toolCall("bash", { command: "touch x" })).reason, /Note: permissionMode of agent worker: .*production-support/);
  });
});

test("#23 a foreground child that loads the extension follows config edits", async () => {
  await withHarness({}, async (h) => {
    await h.sessionStart();
    await withHarness({ fakeWatch: true, projectConfig: {}, env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! }, systemPrompt: tag("lead") }, async (child) => {
      await child.sessionStart();
      await child.agentStart({ customPrompt: tag("lead") });
      assert.equal(await bashBlocked(child), false);
      child.write(".pi/permissions.json", JSON.stringify({ permissions: { deny: ["Bash(touch *)"] }, children: { agentModes: { worker: "default" } } }));
      child.fireWatchEvent(join(child.cwd, ".pi"), "permissions.json");
      assert.equal(await bashBlocked(child), true);
      assert.equal(await spawnMode(child, "worker"), "default");
    });
  });
});

test("#23 a mode change and a config reload drop approvals and keep the records", async () => {
  for (const change of ["mode", "config"]) {
    await withHarness({ fakeWatch: true, flags: { "permission-mode": "default" } }, async (h) => {
      h.writeAgentDef("worker.md", { name: "worker", permissionMode: "default" });
      await h.sessionStart();
      h.choices.push("Allow now");
      assert.equal(await h.toolCall("subagent", { tasks: [task("worker")] }), undefined);
      assert.deepEqual(readSpawnPolicy()?.spawnedModes, { worker: "default" });
      if (change === "mode") for (let i = 0; i < 3; i++) await h.cycleMode(); // back to default
      else {
        h.write(".pi/permissions.json", "{}");
        h.fireWatchEvent(join(h.cwd, ".pi"), "permissions.json");
        await h.toolCall("read", { path: "a" });
      }
      assert.deepEqual(readSpawnPolicy(), { pid: process.pid, mode: "default", agentModes: {}, spawnedModes: { worker: "default" } }, change);
      assert.equal((await h.toolCall("subagent_launch", launch("worker"))).block, true, `${change}: asks again`);
    });
  }
});

test("#23 saving an allow rule from a tasks prompt keeps the answers just given; a changed ask rule drops them", async () => {
  for (const edit of [false, true]) {
    await withHarness({ fakeWatch: true, flags: { "permission-mode": "default" }, projectConfig: { permissions: { ask: ["Agent(worker)"] } } }, async (h) => {
      await h.sessionStart();
      h.choices.push("Allow now", "Allow in project directory");
      assert.equal(await h.toolCall("subagent", { tasks: [task("worker"), task("scout")] }), undefined);
      if (edit) h.write(".pi/permissions.json", JSON.stringify({ permissions: { ask: ["Agent(worker)", "Agent(other)"] } }));
      h.fireWatchEvent(join(h.cwd, ".pi"), "permissions.json");
      h.dialogs.length = 0;
      h.choices.push("Allow now", "Allow now");
      assert.equal(await h.toolCall("subagent_launch", launch("worker")), undefined);
      assert.deepEqual(h.dialogs.map(({ title }) => title), [...(edit ? ["🔒 Agent(worker)"] : []), "🔒 subagent_launch"]);
    });
  }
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

test("#23 an Agent allow rule does not cover a workflow child's launch; allowing subagent_launch does", async () => {
  for (const allow of ["Agent", "Agent(worker)"]) {
    await withHarness({ flags: { "permission-mode": "default" }, projectConfig: { permissions: { allow: [allow] } } }, async (h) => {
      await h.sessionStart();
      assert.equal(await h.toolCall("subagent", allow === "Agent" ? { tasks: [task("worker")] } : task("worker")), undefined, "the call itself");
      assert.equal(h.dialogs.length, 0);
      assert.equal((await h.toolCall("subagent_launch", launch("worker"), false)).block, true, "headless");
      assert.equal((await h.toolCall("subagent_launch", launch("worker"))).block, true);
      h.choices.push("Allow now");
      assert.equal(await h.toolCall("subagent_launch", launch("worker")), undefined);
      assert.equal((await h.toolCall("subagent_launch", launch("worker"))).block, true, "one approval, one launch");
      assert.deepEqual(h.dialogs.map(({ title }) => title), Array(3).fill("🔒 subagent_launch"));
    });
  }
  await withHarness({ flags: { "permission-mode": "default" }, projectConfig: { permissions: { allow: ["subagent_launch"], ask: ["Agent(scout)"] } } }, async (h) => {
    await h.sessionStart();
    assert.equal(await h.toolCall("subagent_launch", launch("worker"), false), undefined);
    assert.equal((await h.toolCall("subagent_launch", launch("scout"), false)).block, true, "an ask rule still wins");
  });
});

for (const [form, call] of [["tasks", { tasks: [task("worker")] }], ["chain", { options: { chain: [task("worker")] } }]] as const) {
  for (const mode of ["default", "acceptEdits"]) {
    test(`#23 ${form} in ${mode} mode: a named allow rule or session approval covers single starts only`, async () => {
      const named = { flags: { "permission-mode": mode }, projectConfig: { permissions: { allow: ["Agent(worker)"] } } };
      await withHarness(named, async (h) => {
        await h.sessionStart();
        assert.equal(await h.toolCall("subagent", task("worker"), false), undefined, "single");
        assert.equal((await h.toolCall("subagent", structuredClone(call), false)).block, true, "headless");
        for (const answer of ["Deny", "Allow now", "Allow for this session"]) {
          h.dialogs.length = 0;
          h.choices.push(answer);
          assert.equal((await h.toolCall("subagent", structuredClone(call)))?.block, answer === "Deny" ? true : undefined, answer);
          assert.deepEqual(h.dialogs.map(({ title }) => title), ["🔒 Agent"]);
        }
      });
      await withHarness({ ...named, child: true, env: { PI_SUBAGENT_EXTENSION_BINDINGS: binding(mode) } }, async (h) => {
        await h.sessionStart();
        assert.equal((await h.toolCall("subagent", structuredClone(call), false)).block, true, "in a child");
      });
      await withHarness({ flags: { "permission-mode": mode } }, async (h) => {
        await h.sessionStart();
        h.choices.push("Allow for this session");
        for (let i = 0; i < 2; i++) assert.equal(await h.toolCall("subagent", task("worker")), undefined);
        assert.equal(h.dialogs.length, 1);
        assert.equal((await h.toolCall("subagent", structuredClone(call))).block, true, "after a session approval of the agent");
      });
      await withHarness({ ...named, projectConfig: { permissions: { allow: ["Agent"] } } }, async (h) => {
        await h.sessionStart();
        assert.equal(await h.toolCall("subagent", structuredClone(call), false), undefined, "a bare allow covers it");
      });
    });
  }
}

test("#23 a session approval given for an agent inside a call answers no prompt about a later call", async () => {
  const batch = { tasks: [task("worker")] };
  const cases: Array<[string, Array<[string, Record<string, unknown>]>, string]> = [
    ["Agent", [["subagent_launch", { workflowRunId: "r", key: "a", resume: "id" }], ["subagent", batch]], "🔒 Agent"],
    ["Agent(worker)", [["subagent", batch], ["subagent", task("worker")]], "🔒 Agent(worker)"],
    ["Agent(worker)", [["subagent_launch", launch("worker")], ["subagent", task("worker")]], "🔒 Agent(worker)"],
  ];
  for (const [rule, [first, second], title] of cases) {
    await withHarness({ projectConfig: { permissions: { ask: [rule] } } }, async (h) => {
      await h.sessionStart();
      h.choices.push("Allow for this session");
      assert.equal(await h.toolCall(first![0], structuredClone(first![1])), undefined, first![0]);
      assert.equal(h.dialogs.length, 1);
      assert.equal(await h.toolCall(first![0], structuredClone(first![1])), undefined, "the same agent again");
      assert.equal(h.dialogs.length, 1);
      assert.equal((await h.toolCall(second![0], structuredClone(second![1]))).block, true, `${first![0]} then ${second![0]}`);
      assert.equal(h.dialogs[1]!.title, title);
    });
  }
});

test("#23 bare Agent rules hold for a launch, and ask once for a tasks call", async () => {
  await withHarness({ projectConfig: { permissions: { deny: ["Agent"] } } }, async (h) => {
    await h.sessionStart();
    assert.match((await h.toolCall("subagent_launch", launch("worker"))).reason, /Denied by rule Agent /);
  });
  await withHarness({ projectConfig: { permissions: { ask: ["Agent"] } } }, async (h) => {
    await h.sessionStart();
    h.choices.push("Allow now");
    assert.equal(await h.toolCall("subagent", { tasks: [task("worker"), task("scout")] }), undefined);
    assert.deepEqual(h.dialogs.map(({ title }) => title), ["🔒 Agent"]);
  });
});

test("#23 approvals: a tasks call answers an Agent ask rule for its children once, and not the launch itself", async () => {
  const ask = { projectConfig: { permissions: { ask: ["Agent(worker)"] } } };
  await withHarness(ask, async (h) => {
    await h.sessionStart();
    h.choices.push("Allow now");
    assert.equal(await h.toolCall("subagent", { tasks: [task("worker")] }), undefined);
    assert.equal(await h.toolCall("subagent_launch", launch("worker")), undefined);
    assert.equal(h.dialogs.length, 1);
    assert.equal((await h.toolCall("subagent_launch", launch("worker"))).block, true, "one approval, one launch");
  });
  await withHarness({ flags: { "permission-mode": "default" } }, async (h) => {
    await h.sessionStart();
    h.choices.push("Allow for this session");
    assert.equal(await h.toolCall("subagent", task("worker")), undefined);
    assert.equal((await h.toolCall("subagent_launch", launch("worker"))).block, true, "a session approval of the agent");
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

test("#23 forceTopLevelAsync keeps a top-level child in the background", async () => {
  for (const child of [false, true]) {
    await withHarness({ ...pinned, child }, async (h) => {
      mkdirSync(join(h.agentDir, "extensions", "subagent"), { recursive: true });
      writeFileSync(join(h.agentDir, "extensions", "subagent", "config.json"), JSON.stringify({ forceTopLevelAsync: true }));
      await h.sessionStart();
      if (child) await h.agentStart({ customPrompt: tag("scout") });
      assert.equal((await h.toolCall("subagent", { ...task("worker"), async: false }))?.block, child ? true : undefined);
    });
  }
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
