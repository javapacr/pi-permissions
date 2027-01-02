/**
 * Configs written for the removed production-support mode (#21): the mode value
 * runs `default` (never the bypass startup default) and the old key is ignored,
 * each with a warning.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { BINDINGS_NAMESPACE, resolveChildMode } from "../child.ts";
import { renderChildrenSection, type DiagnosticsState } from "../diagnostics.ts";
import { withHarness, type Harness } from "./harness.ts";

const OLD = "production-support";
const curl = { command: "curl x" };

const warnings = (h: Harness) => h.notifications.filter((n) => n.type === "warning").map((n) => n.message);

async function assertDefaultMode(h: Harness) {
  assert.equal(h.statuses.at(-1)?.text, "⏵ Default");
  h.choices.push("Deny");
  assert.equal((await h.toolCall("bash", curl))?.block, true);
  assert.equal(h.dialogs.length, 1, "unmatched bash prompts");
}

test("old config: defaultMode runs default mode and warns", async () => {
  await withHarness({ userConfig: { defaultMode: OLD } }, async (h) => {
    await h.sessionStart();
    assert.equal(warnings(h).length, 1);
    assert.match(warnings(h)[0]!, /^defaultMode: production-support mode was removed — treated as default \(.*permissions\.json\)$/);
    assert.match(h.statuses.find((s) => s.key === "permissions-rules")!.text!, /⚠1$/);
    await assertDefaultMode(h);
  });
});

test("old config: --permission-mode runs default mode and warns, over any defaultMode", async () => {
  await withHarness({
    flags: { "permission-mode": OLD },
    userConfig: { defaultMode: "bypassPermissions" },
  }, async (h) => {
    await h.sessionStart();
    assert.deepEqual(warnings(h), ["--permission-mode: production-support mode was removed — treated as default"]);
    await assertDefaultMode(h);
  });
});

test("old config: children.agentModes gives the agent default mode and warns", async () => {
  await withHarness({
    projectConfig: { children: { agentModes: { worker: OLD, oracle: "acceptEdits" } } },
  }, async (h) => {
    await h.sessionStart();
    assert.equal(warnings(h).length, 1);
    assert.match(warnings(h)[0]!, /^children\.agentModes\.worker: production-support mode was removed — treated as default/);
    for (const [agent, mode] of [["worker", "default"], ["oracle", "acceptEdits"]] as const) {
      const input: Record<string, unknown> = { agent, task: "x" };
      assert.equal(await h.toolCall("subagent", input), undefined);
      assert.deepEqual(input.extensionBindings, { [BINDINGS_NAMESPACE]: { mode, agents: { [agent]: mode } } });
    }
    assert.equal(warnings(h).length, 1, "the spawn does not repeat the load warning");
  });
});

test("old config: children.agentModes resolves to default inside the child too", async () => {
  await withHarness({
    child: true,
    env: {
      PI_SUBAGENT_CHILD_AGENT: "worker",
      PI_SUBAGENT_EXTENSION_BINDINGS: JSON.stringify({ [BINDINGS_NAMESPACE]: { mode: "bypassPermissions" } }),
    },
    projectConfig: { children: { agentModes: { worker: OLD } } },
  }, async (h) => {
    await h.sessionStart();
    const verdict = await h.toolCall("bash", curl);
    assert.equal(verdict?.block, true);
    assert.match(verdict!.reason, /Default mode .*Note: children\.agentModes\.worker: production-support mode was removed — treated as default\./);
  });
});

test("old config: diagnostics shows the mode an old children.agentModes entry runs", () => {
  const state = { mode: "default", childrenKeys: { agentModes: { worker: OLD, oracle: "acceptEdits" } } };
  const lines = renderChildrenSection(state as unknown as DiagnosticsState);
  assert.ok(lines.includes("  worker: default (was production-support)"));
  assert.ok(lines.includes("  oracle: acceptEdits"));
});

test("old config: productionSupport key is ignored and warns", async () => {
  await withHarness({
    flags: { "permission-mode": "default" },
    projectConfig: { productionSupport: { readOnlyBash: ["curl *"] } },
  }, async (h) => {
    await h.sessionStart();
    assert.equal(warnings(h).length, 1);
    assert.match(warnings(h)[0]!, /^productionSupport: key ignored — production-support mode was removed/);
    await assertDefaultMode(h);
  });
});

test("old config: hot-reload warns about a newly added use, once", async () => {
  await withHarness({ fakeWatch: true, projectConfig: {} }, async (h) => {
    await h.sessionStart();
    assert.deepEqual(warnings(h), []);
    for (const extra of [{}, { defaultMode: "acceptEdits" }]) {
      h.write(".pi/permissions.json", JSON.stringify({ productionSupport: {}, ...extra }));
      h.fireWatchEvent(`${h.cwd}/.pi`, "permissions.json");
      await h.toolCall("read", { path: `${h.cwd}/a.ts` });
      assert.equal(warnings(h).length, 1);
    }
  });
});

test("old config: agent frontmatter permissionMode gives the agent default mode and warns once", async () => {
  await withHarness({}, async (h) => {
    h.writeAgentDef("worker.md", { name: "worker", permissionMode: OLD });
    await h.sessionStart();
    for (let i = 0; i < 2; i++) {
      const input: Record<string, unknown> = { agent: "worker", task: "x" };
      assert.equal(await h.toolCall("subagent", input), undefined);
      assert.deepEqual(input.extensionBindings, { [BINDINGS_NAMESPACE]: { mode: "default", agents: { worker: "default" } } }, "not the parent's bypass");
    }
    assert.deepEqual(warnings(h), ["permissionMode of agent worker: production-support mode was removed — treated as default"]);
  });
});

test("agent frontmatter: CRLF files and trailing comments keep their permissionMode, name and aliases", async () => {
  const warning = "permissionMode of agent worker: production-support mode was removed — treated as default";
  const lf = (mode: string) => `---\nname: worker\naliases: helper, hand\npermissionMode: ${mode}\ndescription: x\n---\n\nBody.\n`;
  const crlf = (mode: string) => lf(mode).replaceAll("\n", "\r\n");
  const cases: [string, string, string, string[]][] = [
    // [file, content, agent spawned, warnings]
    ["worker.md", crlf(OLD), "worker", [warning]],
    ["worker.md", crlf("default"), "worker", []],
    ["other.md", crlf("default"), "worker", []],
    ["other.md", crlf("default"), "hand", []],
    ["worker.md", lf(`${OLD} # old`), "worker", [warning]],
    ["worker.md", lf(`"${OLD}" # old`), "worker", [warning]],
    ["worker.md", crlf(`${OLD}\t# old`), "worker", [warning]],
    ["worker.md", lf("default # prompts"), "worker", []],
    // The key right before the closing --- (its \r has no \n after it once the block is cut).
    ["worker.md", `---\r\ndescription: d\r\nname: worker\r\npermissionMode: ${OLD}\r\n---\r\n`, "worker", [warning]],
    ["worker.md", "---\r\ndescription: d\r\nname: worker\r\npermissionMode: default\r\n---\r\n", "worker", []],
    ["worker.md", "---\r\ndescription: d\r\nname: worker\r\npermissionMode: default # c\r\n---\r\n", "worker", []],
    ["other.md", "---\r\ndescription: d\r\npermissionMode: default\r\nname: worker\r\n---\r\n", "worker", []],
    ["other.md", "---\r\ndescription: d\r\npermissionMode: default\r\nname: x\r\naliases: helper, hand\r\n---\r\n", "hand", []],
  ];
  for (const [file, content, agent, expected] of cases) {
    const label = JSON.stringify([file, content, agent]);
    await withHarness({}, async (h) => {
      h.write(`.pi/agents/${file}`, content);
      await h.sessionStart();
      const input: Record<string, unknown> = { agent, task: "x" };
      assert.equal(await h.toolCall("subagent", input), undefined);
      assert.deepEqual(input.extensionBindings, { [BINDINGS_NAMESPACE]: { mode: "default", agents: { [content.includes("name: x") ? "x" : "worker"]: "default" } } }, label);
      assert.deepEqual(warnings(h), expected, label);
    });
  }
});

test("agent frontmatter: a # in a name stays part of it, as in pi-subagents", async () => {
  await withHarness({}, async (h) => {
    h.writeAgentDef("other.md", { name: "worker # 2", permissionMode: "default" });
    await h.sessionStart();
    for (const [agent, mode] of [["worker # 2", "default"], ["worker", "bypassPermissions"]] as const) {
      const input: Record<string, unknown> = { agent, task: "x" };
      assert.equal(await h.toolCall("subagent", input), undefined);
      assert.deepEqual(input.extensionBindings, { [BINDINGS_NAMESPACE]: { mode, agents: { [agent]: mode } } }, agent);
    }
  });
});

test("old config: agent frontmatter permissionMode runs default inside the child, reason warns", async () => {
  await withHarness({ child: true, env: { PI_SUBAGENT_CHILD_AGENT: "worker" } }, async (h) => {
    h.writeAgentDef("worker.md", { name: "worker", permissionMode: OLD });
    await h.sessionStart();
    const verdict = await h.toolCall("bash", curl);
    assert.equal(verdict?.block, true);
    assert.match(verdict!.reason, /Default mode .*Note: permissionMode of agent worker: production-support mode was removed — treated as default\./);
  });
});

test("old config: mode inherited from an older parent runs default, reason warns, grandchild gets default", async () => {
  await withHarness({
    child: true,
    env: { PI_SUBAGENT_EXTENSION_BINDINGS: JSON.stringify({ [BINDINGS_NAMESPACE]: { mode: OLD } }) },
    projectConfig: { permissions: { allow: ["Agent(worker)"] } },
  }, async (h) => {
    await h.sessionStart();
    const verdict = await h.toolCall("bash", curl);
    assert.equal(verdict?.block, true);
    assert.match(verdict!.reason, /Default mode .*Note: mode inherited from the parent session: production-support mode was removed — treated as default\./);
    const input: Record<string, unknown> = { agent: "worker", task: "x" };
    assert.equal(await h.toolCall("subagent", input), undefined);
    assert.deepEqual(input.extensionBindings, { [BINDINGS_NAMESPACE]: { mode: "default", agents: { worker: "default" } } });
  });
});

test("old config: an override that beats the removed inherited mode raises no warning", () => {
  const seen: string[] = [];
  const mode = resolveChildMode({
    agentName: "worker", cwd: "/nonexistent-21", home: "/nonexistent-21", agentDir: "/nonexistent-21",
    children: { agentModes: { worker: "acceptEdits" } }, userChildren: { agentModes: { worker: "acceptEdits" } }, inherited: OLD, onRemoved: (w) => seen.push(w),
  });
  assert.equal(mode, "acceptEdits");
  assert.deepEqual(seen, []);
});

test("old config: a later scope and --dangerously-skip-permissions still win over the replaced value", async () => {
  for (const { local, ...opts } of [
    { projectConfig: { defaultMode: OLD }, local: { defaultMode: "bypassPermissions" } },
    { userConfig: { defaultMode: OLD }, flags: { "dangerously-skip-permissions": true, "permission-mode": OLD } },
  ]) {
    await withHarness(opts, async (h) => {
      if (local) h.write(".pi/permissions.local.json", JSON.stringify(local));
      await h.sessionStart();
      assert.equal(h.statuses.at(-1)?.text, "⏭ Bypass Permissions");
      assert.match(warnings(h)[0]!, /^defaultMode: production-support mode was removed — treated as default/);
    });
  }
});

test("old config: a block reason does not blame an agentModes entry a later scope overrode", async () => {
  await withHarness({
    child: true,
    env: {
      PI_SUBAGENT_CHILD_AGENT: "worker",
      PI_SUBAGENT_EXTENSION_BINDINGS: JSON.stringify({ [BINDINGS_NAMESPACE]: { mode: "default" } }),
    },
    userConfig: { children: { agentModes: { worker: OLD } } },
    projectConfig: { children: { agentModes: { oracle: "acceptEdits" } } },
  }, async (h) => {
    await h.sessionStart();
    const verdict = await h.toolCall("bash", curl);
    assert.equal(verdict?.block, true);
    assert.doesNotMatch(verdict!.reason, /Note:/);
  });
});

test("ordinary config issues are counted but raise no warning notification", async () => {
  await withHarness({ projectConfig: { permissions: { allow: ["Write(/x)"] } } }, async (h) => {
    await h.sessionStart();
    assert.match(h.statuses.find((s) => s.key === "permissions-rules")!.text!, /⚠1$/);
    assert.deepEqual(warnings(h), []);
  });
});
