/**
 * Configs written for the removed production-support mode (#21): the mode value
 * runs `default` (never the bypass startup default) and the old key is ignored,
 * each with a warning.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { BINDINGS_NAMESPACE } from "../child.ts";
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
    assert.match(warnings(h)[0]!, /^defaultMode: production-support mode was removed — using default \(.*permissions\.json\)$/);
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
    assert.deepEqual(warnings(h), ["--permission-mode: production-support mode was removed — using default"]);
    await assertDefaultMode(h);
  });
});

test("old config: children.agentModes gives the agent default mode and warns", async () => {
  await withHarness({
    projectConfig: { children: { agentModes: { worker: OLD, oracle: "acceptEdits" } } },
  }, async (h) => {
    await h.sessionStart();
    assert.equal(warnings(h).length, 1);
    assert.match(warnings(h)[0]!, /^children\.agentModes\.worker: production-support mode was removed — using default/);
    for (const [agent, mode] of [["worker", "default"], ["oracle", "acceptEdits"]] as const) {
      const input: Record<string, unknown> = { agent, task: "x" };
      assert.equal(await h.toolCall("subagent", input), undefined);
      assert.deepEqual(input.extensionBindings, { [BINDINGS_NAMESPACE]: { mode } });
    }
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
    assert.match(verdict!.reason, /Default mode/);
  });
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
