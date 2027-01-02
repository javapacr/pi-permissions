/**
 * #23: no child runs looser than the version before the fix (affe7dd) ran it.
 * The expected modes were recorded from that version; the named cases are the
 * ones a review of PR #31 found looser.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { outcome, scenarios, type Scenario } from "./fix-23-scenarios.ts";
import { withHarness } from "./harness.ts";

const PROJECT = "code/proj/.pi/agents/";
/** Looser modes are set here: a project file can only tighten (#40). */
const USER = ".agents/";
const worker = (fields = "", head = "name: worker\ndescription: d\n") => `---\n${head}${fields}---\nBody.\n`;
const strict = "permissionMode: default\n";
const loose = "permissionMode: bypassPermissions\n";
const config = (agentModes: Record<string, string>, extra = {}) => ({
  "A:permissions.json": JSON.stringify({ permissions: { allow: ["Agent", "subagent_launch", "subagent_workflow"] }, children: { agentModes }, ...extra }),
});
const single = (agent: string, extra = {}) => ({ form: "single" as const, agent, ...extra });
const bypass = "bypassPermissions";

/** Each child runs in default mode (0). `runs`: the agent pi-subagents starts, per call. */
const CASES: Array<[string, Scenario, string?, string?]> = [
  // RC-4133d1073615: an alias the parent cannot resolve
  ["block-list alias of a file pinned looser", { mode: "default", files: { [`${USER}worker.md`]: worker(`aliases:\n  - w\n${loose}`) }, call: single("w") }],
  ["block-list alias pinned strict in config", { files: { [`${USER}worker.md`]: worker(`aliases:\n  - w\n${loose}`), ...config({ w: "default" }) }, call: single("w") }],
  ["builtin alias pinned strict, the agent itself looser", { files: config({ advisor: "default", oracle: bypass }), call: single("advisor") }, "oracle"],
  ["tasks: builtin alias, the agent itself pinned looser", { mode: "default", files: config({ worker: bypass }), call: { form: "tasks", agent: "coder" } }],
  // RC-9e575d99a120: `cwd` on the call
  ["cwd outside the project", { files: { [`${PROJECT}worker.md`]: worker(strict) }, call: single("worker", { cwd: "../../other" }) }],
  ["cwd in a subfolder with its own .pi", { files: { [`${PROJECT}worker.md`]: worker(strict), "code/proj/sub/.pi/x": "" }, call: single("worker", { cwd: "sub" }) }],
  ["cwd in a folder that pins the agent looser", { mode: "default", files: { "code/proj/sub/.pi/agents/worker.md": worker(loose) }, call: single("worker", { cwd: "sub" }) }],
  // RC-2e1f16f6f25a: files pi-subagents skips
  ["a pin without a description", { files: { [`${PROJECT}worker.md`]: worker(strict, "name: worker\n") }, call: single("worker") }],
  ["a pin without name and description", { files: { [`${PROJECT}worker.md`]: worker(strict, "") }, call: single("worker") }],
  ["the same for tasks", { files: { [`${PROJECT}worker.md`]: worker(strict, "") }, call: { form: "tasks", agent: "worker" } }],
  ["the same for a workflow", { files: { [`${PROJECT}worker.md`]: worker(strict, "") }, call: { form: "workflow", agent: "worker" } }],
  // RC-a2c19a98d357: an entry for another agent
  ["an entry for the short name of a packaged agent", { mode: "default", files: { [`${PROJECT}w.md`]: worker("package: team\n"), ...config({ worker: bypass }) }, call: single("team.worker") }, "team.worker"],
  ["the same for a workflow", { mode: "default", files: { [`${PROJECT}w.md`]: worker("package: team\n"), ...config({ worker: bypass }) }, call: { form: "workflow", agent: "team.worker" } }, "team.worker"],
  ["an entry for an alias against the agent's own pin", { files: { [`${PROJECT}worker.md`]: worker(`aliases: helper\n${strict}`), ...config({ helper: bypass }) }, call: single("worker") }],
  ["an entry for the full name, started by an alias", { mode: "default", files: { [`${PROJECT}worker.md`]: worker("aliases: w\n"), ...config({ worker: bypass }) }, call: single("w") }],
  // RC-149732230947: a foreground child that loads the extension
  ["a foreground child under defaultMode", { mode: bypass, files: config({}, { defaultMode: "default" }), call: single("worker", { async: false }), then: { foreground: {} } }],
  // RC-ba055fe4aa19: entries a child was handed
  ["a strict child's own start", { files: { "code/proj/.pi/permissions.json": JSON.stringify({ children: { agentModes: { scout: "default", worker: bypass } } }) }, call: single("scout", { cwd: "../../other" }), then: { grandchild: single("worker") } }, "scout", "worker"],
  // RC-67d70f939a1a: parent folders pi-subagents only reads as agentScanDirs
  ["a pin in ~/.pi/agents", { files: { ".pi/agents/worker.md": worker(strict) }, call: single("worker") }],
  ["a pin in an outer project", { files: { "code/.pi/agents/worker.md": worker(strict), "code/proj/.pi/x": "" }, call: single("worker") }],
  // The user can loosen `tasks` and `chain` children only by changing the session's mode.
  ["tasks: a pin looser than the session", { mode: "default", files: { [`${USER}worker.md`]: worker(loose) }, call: { form: "tasks", agent: "worker" } }],
  ["chain: a pin looser than the session", { mode: "default", files: config({ worker: bypass }), call: { form: "chain", agent: "worker" } }],
  ["a resumed child keeps the limit", { mode: "default", files: { [`${USER}worker.md`]: worker(loose) }, call: { form: "tasks", agent: "worker" }, then: { resumedFrom: bypass } }],
];

for (const [label, scenario, first = "worker", second = first] of CASES) {
  test(`#23 no looser than before: ${label}`, async () => {
    const names = [first, second];
    assert.equal(await outcome(withHarness, scenario, () => names.shift()!), 0);
  });
}

test("#23 a single start still gets a looser mode set for the name it uses", async () => {
  const files = { [`${PROJECT}w.md`]: worker("package: team\naliases: w\n") };
  for (const name of ["worker", "w", "team.worker"]) {
    for (const form of ["single", "workflow"] as const) {
      assert.equal(await outcome(withHarness, { mode: "default", files: { ...files, ...config({ [name]: bypass }) }, call: { form, agent: name } }, () => "team.worker"), 2, `${form} ${name}`);
    }
  }
  assert.equal(await outcome(withHarness, { mode: "default", files: { [`${USER}worker.md`]: worker(loose) }, call: single("worker") }, () => "worker"), 2);
});

test("#23 a mode set for the alias used beats the agent file in the child too, whatever the session's mode", async () => {
  for (const mode of ["default", "acceptEdits", bypass]) {
    for (const form of ["single", "workflow"] as const) {
      const files = { [`${PROJECT}worker.md`]: worker(`aliases: w\n${strict}`), ...config({ w: bypass }) };
      assert.equal(await outcome(withHarness, { mode, files, call: { form, agent: "w" } }, () => "worker"), 2, `${mode} ${form}`);
    }
  }
});

test("#23 a tasks or chain child with a looser pin is not started in the foreground of a stricter session", async () => {
  for (const [form, head, expected] of [["tasks", "", -1], ["chain", "", -1], ["workflow", "", 2], ["tasks", "async: true\n", 0]] as const) {
    const files = { [`${USER}worker.md`]: worker(`${loose}${head}`), "A:extensions/subagent/config.json": JSON.stringify({ asyncByDefault: false }) };
    assert.equal(await outcome(withHarness, { mode: "default", files, call: { form, agent: "worker" } }, () => "worker"), expected, `${form} ${head}`);
  }
});

test("#23 the foreground check keeps a batch's limit when the task text or the agent file differs at the offer", async () => {
  await withHarness({ flags: { "permission-mode": "default" }, projectConfig: { permissions: { allow: ["Agent", "subagent_launch"] } } }, async (h) => {
    await h.sessionStart();
    const offer = (extra = {}) => h.toolCall("subagent_launch", { workflowRunId: "r", key: "k", agent: "worker", task: "expanded", async: false, ...extra });
    h.writeUserAgent("worker.md", worker(strict));
    assert.equal(await h.toolCall("subagent", { options: { chain: [{ agent: "scout", task: "t" }, { agent: "worker" }] } }), undefined);
    h.writeUserAgent("worker.md", worker(loose));
    assert.match((await offer()).reason, /foreground/);
    assert.equal(await offer({ async: true }), undefined, "an agent pi-subagents forces into the background");
    for (let i = 0; i < 3; i++) await h.cycleMode(); // back to default
    assert.equal(await offer(), undefined, "a mode change ends it: a workflow child with a looser pin");
  });
});

test("#23 random starts run no looser than before", async () => {
  // One line per scenario: the mode before the fix and the agents that ran; null when pi-subagents finds no such agent.
  const recorded = JSON.parse(readFileSync(new URL("./fixtures/fix-23-main-modes.json", import.meta.url), "utf8")) as Array<[number, ...string[]] | null>;
  let index = 0;
  for (const scenario of scenarios(23, recorded.length)) {
    const [before, ...names] = recorded[index++] ?? [];
    if (before === undefined) continue;
    const now = await outcome(withHarness, scenario, () => names.shift() ?? "");
    assert.ok(now <= before, `scenario ${index}: ${now}, before ${before}\n${JSON.stringify(scenario, null, 1)}`);
  }
});
