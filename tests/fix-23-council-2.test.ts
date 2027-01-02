/** #23: findings of the second council review of PR #31. */

import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SPAWN_POLICY_ENV, readSpawnPolicy } from "../spawn.ts";
import { withHarness, type Harness, type HarnessOptions } from "./harness.ts";

const tag = (name: string) => `<active_agent name="${name}"/>\n\nAgent body.`;
const task = (agent: string) => ({ agent, task: "t" });
const agentFile = (fields: string) => `---\ndescription: d\n${fields}\n---\nBody.\n`;
const bypass = "bypassPermissions";
const bashBlocked = async (h: Harness) => (await h.toolCall("bash", { command: "touch x" }, false))?.block === true;

/** An installed pi-subagents with a built-in `worker`, alias `coder`, in a place the extension cannot guess. */
async function withPackage(fn: (toolsPath: string) => Promise<void>, name = "pi-subagents") {
  const root = mkdtempSync(join(tmpdir(), "piperm-pkg-"));
  try {
    mkdirSync(join(root, "agents"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name }));
    writeFileSync(join(root, "agents", "worker.md"), agentFile("name: worker\naliases: developer, coder"));
    await fn(join(root, "src", "index.ts"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Whether bash is blocked in the child of a single start. */
async function singleStart(parent: HarnessOptions, call: string, runs: string): Promise<boolean> {
  let env: Record<string, string> = {};
  await withHarness(parent, async (h) => {
    await h.sessionStart();
    const input: Record<string, unknown> = task(call);
    assert.equal(await h.toolCall("subagent", input), undefined);
    env = {
      [SPAWN_POLICY_ENV]: JSON.stringify({ ...JSON.parse(process.env[SPAWN_POLICY_ENV]!), pid: 1 }),
      PI_SUBAGENT_EXTENSION_BINDINGS: JSON.stringify(input.extensionBindings),
    };
  });
  let blocked = true;
  await withHarness({ child: true, userConfig: parent.userConfig, env }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: tag(runs) });
    blocked = await bashBlocked(h);
  });
  return blocked;
}

const withModes = (mode: string, agentModes: Record<string, string>, toolsPath?: string): HarnessOptions => ({
  flags: { "permission-mode": mode },
  userConfig: { permissions: { allow: ["Agent"] }, children: { agentModes } },
  ...(toolsPath ? { toolsPath } : {}),
});

test("#23 a looser entry for a built-in alias works on a single start, wherever pi-subagents is installed (RC-53a478fb4f88)", async () => {
  await withPackage(async (toolsPath) => {
    for (const mode of ["default", "acceptEdits"]) {
      assert.equal(await singleStart(withModes(mode, { coder: bypass }, toolsPath), "coder", "worker"), false, mode);
    }
    assert.equal(await singleStart(withModes(bypass, { coder: "default" }, toolsPath), "coder", "worker"), true, "a stricter entry");
    assert.equal(await singleStart(withModes("default", { developer: bypass }, toolsPath), "coder", "worker"), true, "an entry for another alias");
    assert.equal(await singleStart(withModes("default", {}, toolsPath), "coder", "worker"), true, "no entry");
  });
});

test("#23 a built-in agent's name or alias is left alone where settings can give it to another agent", async () => {
  await withPackage(async (toolsPath) => {
    // `coder` is an agent of its own here, in a directory this extension does not read.
    for (const subagents of [{ disableBuiltins: true }, { agentScanDirs: ["/elsewhere"] }]) {
      let env: Record<string, string> = {};
      const parent = withModes("default", { coder: bypass, worker: "default" }, toolsPath);
      await withHarness(parent, async (h) => {
        writeFileSync(join(h.agentDir, "settings.json"), JSON.stringify({ subagents }));
        await h.sessionStart();
        const input: Record<string, unknown> = task("coder");
        assert.equal(await h.toolCall("subagent", input), undefined);
        assert.deepEqual(readSpawnPolicy()?.spawnedModes, { coder: bypass });
        env = { PI_SUBAGENT_EXTENSION_BINDINGS: JSON.stringify(input.extensionBindings) };
      });
      await withHarness({ child: true, userConfig: parent.userConfig, env }, async (h) => {
        await h.sessionStart();
        await h.agentStart({ customPrompt: tag("coder") });
        assert.equal(await bashBlocked(h), false, JSON.stringify(subagents));
      });
    }
  });
});

test("#23 tools of another package name no built-in agents", async () => {
  await withPackage(async (toolsPath) => {
    assert.equal(await singleStart(withModes("default", { coder: bypass }, toolsPath), "coder", "worker"), true);
  }, "other-package");
});

/** Counts reads per agent file while `fn` runs. */
async function readsPerFile(fn: () => Promise<unknown>): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const original = fs.readFileSync;
  fs.readFileSync = ((path: unknown, ...rest: unknown[]) => {
    if (String(path).endsWith(".md") && fs.existsSync(String(path))) counts[String(path)] = (counts[String(path)] ?? 0) + 1;
    return (original as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    await fn();
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
  return counts;
}

test("#23 a tool call reads each agent file at most once, however many agents were started (RC-98f36b9cbd71)", async () => {
  await withHarness({}, async (h) => {
    for (let i = 0; i < 5; i++) h.writeAgentDef(`a${i}.md`, { name: `a${i}` });
    await h.sessionStart();
    const names = [0, 1, 2, 3, 4].map((i) => `a${i}`);
    const calls: Array<[string, Record<string, unknown>]> = [
      ...names.map((name): [string, Record<string, unknown>] => ["subagent", task(name)]),
      ["subagent", { ...task("a1"), cwd: "sub" }],
      ["subagent", { tasks: names.map(task) }],
      ...names.map((name): [string, Record<string, unknown>] => ["subagent_launch", { workflowRunId: "r", key: name, ...task(name) }]),
    ];
    mkdirSync(join(h.cwd, "sub"));
    for (const [tool, input] of calls) {
      const counts = await readsPerFile(async () => assert.equal(await h.toolCall(tool, input), undefined));
      assert.equal(Object.keys(counts).length, 5, "the files are read");
      assert.deepEqual(Object.values(counts).filter((count) => count > 1), [], `${tool} ${JSON.stringify(input)}`);
    }
  });
});

test("#23 an agent file edited between two calls, or while a prompt is open, counts for the start", async () => {
  await withHarness({ flags: { "permission-mode": "default" } }, async (h) => {
    h.writeAgentDef("worker.md", { name: "worker", permissionMode: bypass });
    await h.sessionStart();
    const start = async () => {
      const input: Record<string, unknown> = task("worker");
      h.choices.push("Allow now");
      assert.equal(await h.toolCall("subagent", input), undefined);
      return (input.extensionBindings as Record<string, { mode: string }>)["pi-permissions/1"]!.mode;
    };
    assert.equal(await start(), bypass);
    h.writeAgentDef("worker.md", { name: "worker", permissionMode: "acceptEdits" });
    assert.equal(await start(), "acceptEdits");

    const shift = h.choices.shift.bind(h.choices);
    h.choices.shift = () => { // the user edits the file before answering
      h.writeAgentDef("worker.md", { name: "worker", permissionMode: "default" });
      return shift();
    };
    assert.equal(await start(), "default");
    assert.equal(readSpawnPolicy()?.spawnedModes?.worker, "default");
  });
});

test("#23 a finished foreground child leaves the parent's policy as it was (RC-de7ee06f6492)", async () => {
  const strict = { defaultMode: "default" };
  await withHarness({ userConfig: strict }, async (h) => {
    await h.sessionStart();
    await h.cycleMode();
    await h.cycleMode(); // bypass
    const before = process.env[SPAWN_POLICY_ENV]!;
    assert.equal(readSpawnPolicy()?.mode, bypass);
    const child = (env: string, fn: (c: Harness) => Promise<void>) =>
      withHarness({ userConfig: strict, systemPrompt: tag("scout"), env: { [SPAWN_POLICY_ENV]: env } }, async (c) => {
        await c.sessionStart();
        await c.agentStart({ customPrompt: tag("scout") });
        assert.equal(readSpawnPolicy()?.mode, "default");
        await fn(c);
      });

    await child(before, async (first) => {
      await first.shutdown();
      assert.equal(process.env[SPAWN_POLICY_ENV], before);
    });

    process.env[SPAWN_POLICY_ENV] = before;
    await child(before, async (first) => {
      await child(process.env[SPAWN_POLICY_ENV]!, async (second) => {
        await first.shutdown();
        assert.equal(readSpawnPolicy()?.mode, "default", "the second child still runs");
        await second.shutdown();
        assert.equal(process.env[SPAWN_POLICY_ENV], before, "in whatever order they end");
      });
    });

    process.env[SPAWN_POLICY_ENV] = before;
    await child(before, async (first) => {
      await h.cycleMode(); // the parent moves on to default mode while it runs
      await first.shutdown();
      assert.equal(readSpawnPolicy()?.mode, "default", "the parent's latest mode, not the earlier one");
    });
  });
});

test("#23 a running foreground child's workflow keeps its mode after another one ended", async () => {
  await withHarness({ flags: { "permission-mode": bypass } }, async (h) => {
    await h.sessionStart();
    const parent = process.env[SPAWN_POLICY_ENV]!;
    const userConfig = { permissions: { allow: ["subagent_workflow"] } };
    await withHarness({ guarded: true, userConfig, flags: { "permission-mode": "default" }, systemPrompt: tag("scout"), env: { [SPAWN_POLICY_ENV]: parent } }, async (first) => {
      await first.sessionStart();
      await first.agentStart({ customPrompt: tag("scout") });
      process.env[SPAWN_POLICY_ENV] = parent; // as the parent, or a sibling that ended, leaves it
      assert.equal(await first.toolCall("subagent_workflow", { script: "…" }), undefined);
      assert.equal(readSpawnPolicy()?.mode, "default");
    });
  });
});

test("#23 foreground children that outlive the parent session leave no policy behind", async () => {
  await withHarness({}, async (h) => {
    await h.sessionStart();
    const env = { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! };
    await withHarness({ systemPrompt: tag("a"), env }, async (first) => {
      await first.sessionStart();
      await first.agentStart({ customPrompt: tag("a") });
      await withHarness({ systemPrompt: tag("b"), env }, async (second) => {
        await second.sessionStart();
        await second.agentStart({ customPrompt: tag("b") });
        await h.shutdown();
        await second.shutdown();
        assert.equal(process.env[SPAWN_POLICY_ENV], undefined);
        await first.agentStart({ customPrompt: tag("a") }); // publishes once more
        await first.shutdown();
        assert.equal(process.env[SPAWN_POLICY_ENV], undefined);
      });
    });
  });
});

test("#23 a child without an agent name names agentModes as the source of a removed mode (RC-d53aef816327)", async () => {
  const env = { PI_SUBAGENT_EXTENSION_BINDINGS: JSON.stringify({ "pi-permissions/1": { mode: bypass } }) };
  await withHarness({ child: true, env, projectConfig: { children: { agentModes: { other: "production-support" } } } }, async (h) => {
    await h.sessionStart();
    await h.agentStart({ customPrompt: "no tag" });
    const { reason } = await h.toolCall("bash", { command: "touch x" }, false);
    assert.match(reason, /children\.agentModes/);
    assert.doesNotMatch(reason, /inherited from the parent session/);
  });
});
