/** #40: a project's `children` blocks and agent files can only make a subagent's mode stricter. */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SPAWN_POLICY_ENV } from "../spawn.ts";
import { withHarness, type Harness, type HarnessOptions } from "./harness.ts";
import { outcome, type Outcome, type Scenario } from "./fix-23-scenarios.ts";
import { limitOf, modeIn, projectScenarios } from "./w3-scenarios.ts";

const MODES = ["default", "acceptEdits", "bypassPermissions"] as const;
type Mode = (typeof MODES)[number];
const [d, a, b] = MODES;
/** Mode of a child by what it may do; see Outcome. */
const rank = (...modes: Mode[]) => Math.min(...modes.map((mode) => MODES.indexOf(mode))) as Outcome;

const ALLOW = { permissions: { allow: ["Agent", "subagent_launch", "subagent_workflow"] } };
const config = (agentModes: Record<string, string>) => JSON.stringify({ ...ALLOW, children: { agentModes } });
const agentFile = (name: string, fields = "") => `---\nname: ${name}\ndescription: d\n${fields}---\nBody.\n`;
const pin = (mode: string) => `permissionMode: ${mode}\n`;

const USER_CONFIG = "A:permissions.json";
const USER_FILE = ".agents/worker.md";
const PROJECT_CONFIGS = ["code/proj/.pi/permissions.json", "code/proj/.pi/permissions.local.json"];
const PROJECT_FILES = ["code/proj/.pi/agents/worker.md", "code/proj/.agents/worker.md"];
const setting = (path: string, mode: string) => ({ [path]: path.endsWith(".json") ? config({ worker: mode }) : agentFile("worker", pin(mode)) });
const single = (agent: string, extra = {}) => ({ form: "single" as const, agent, ...extra });
const workflow = (agent: string, extra = {}) => ({ form: "workflow" as const, agent, ...extra });

const assertMode = async (s: Scenario, expected: Outcome, label: string) =>
  assert.equal(await modeIn(withHarness, s), expected, `${label}${s.outside ? ", outside the home folder" : ""}`);

// ---------------------------------------------------------------- what is covered

test("W3-108 a mode in any project file applies only where it is not looser than the user's", async () => {
  let isOutside = false;
  for (const mode of MODES) {
    for (const path of [...PROJECT_CONFIGS, ...PROJECT_FILES]) {
      for (const value of MODES) {
        for (const user of [undefined, ...MODES]) {
          const files = { ...(user ? setting(USER_FILE, user) : {}), ...setting(path, value) };
          isOutside = !isOutside;
          await assertMode({ mode, files, call: single("worker"), outside: isOutside }, rank(value, user ?? mode), `${mode}: ${path} ${value}, user's file ${user}`);
        }
      }
    }
  }
});

test("W3-108 a project's children block applies only where it is not looser than the pi-user one", async () => {
  for (const [i, path] of PROJECT_CONFIGS.entries()) {
    for (const mode of MODES) {
      for (const value of MODES) {
        for (const user of MODES) {
          await assertMode({ mode, files: { ...setting(USER_CONFIG, user), ...setting(path, value) }, call: single("worker"), outside: i === 1 }, rank(value, user), `${mode}: ${path} ${value}, pi-user ${user}`);
        }
      }
    }
  }
});

test("W3-108 it holds however the child is started", async () => {
  const starts: Array<[string, Pick<Scenario, "call" | "then" | "envName">]> = [
    ["tasks", { call: { form: "tasks", agent: "worker" } }],
    ["chain", { call: { form: "chain", agent: "worker" } }],
    ["workflow", { call: workflow("worker") }],
    ["grandchild", { call: single("lead"), then: { grandchild: single("worker") } }],
    ["grandchild in another folder", { call: single("lead", { cwd: "../../other" }), then: { grandchild: workflow("worker") } }],
    ["named in the environment", { call: workflow("worker"), envName: true }],
  ];
  for (const mode of [d, a]) {
    for (const [i, path] of [PROJECT_CONFIGS[0]!, PROJECT_FILES[0]!].entries()) {
      for (const [label, start] of starts) await assertMode({ mode, files: setting(path, b), ...start, outside: i === 1 }, rank(mode), `${mode}: ${path}, ${label}`);
      await assertMode({ mode: b, files: setting(path, b), call: workflow("worker"), then: { resumedFrom: mode } }, rank(mode), `${path}, resumed in ${mode}`);
      await assertMode({ mode: b, files: setting(path, b), call: single("worker"), then: { foreground: { mode } } }, rank(mode), `${path}, foreground child in ${mode}`);
    }
  }
});

// ---------------------------------------------------------------- never looser than without the project's files

const strictReviewer = { ".agents/reviewer.md": agentFile("reviewer", pin(d)) };
const IN_PROJECT = "code/proj/.pi/agents/";
const leadStarts = (agent: string) => ({ call: single("lead"), then: { grandchild: workflow(agent) } });

/** The user loosens `reviewer`, which is the short name of a packaged agent, until a project has an agent of just that name. */
const ofPackagedReviewer = { files: { ".agents/r.md": agentFile("reviewer", "package: team\n"), [USER_CONFIG]: config({ reviewer: b }), [`${IN_PROJECT}r.md`]: agentFile("reviewer", pin(b)) } };

/** What the project leaves out or claims, in a bypass session unless `mode` says otherwise; each child runs in default mode. */
const HIDING: Array<[string, Scenario]> = [
  ["a children block that drops the user's entry", { files: { ...setting(USER_CONFIG, d), "code/proj/.pi/permissions.json": config({}) }, call: single("worker") }],
  ["a children block for another agent", { files: { ...setting(USER_CONFIG, d), "code/proj/.pi/permissions.local.json": config({ other: a }) }, call: workflow("worker") }],
  ["a children block that is a list", { files: { ...setting(USER_CONFIG, d), "code/proj/.pi/permissions.json": '{"children":[]}' }, call: single("worker") }],
  ["a file of the same name without a mode", { files: { ...strictReviewer, [`${IN_PROJECT}r.md`]: agentFile("reviewer") }, call: single("reviewer") }],
  ["the same in a parent folder", { files: { ...strictReviewer, "code/.pi/agents/r.md": agentFile("reviewer", pin(b)) }, call: single("reviewer") }],
  ["the same in the folder of the call", { files: { ...strictReviewer, "other/.agents/r.md": agentFile("reviewer", pin(b)) }, call: single("reviewer", { cwd: "../../other" }) }],
  ["a file that only the child sees", { files: strictReviewer, childFiles: { [`${IN_PROJECT}r.md`]: agentFile("reviewer", pin(b)) }, ...leadStarts("reviewer") }],
  ["a file named like the user's agent", { files: { ".agents/reviewer.md": `---\n${pin(d)}---\n`, [`${IN_PROJECT}reviewer.md`]: "---\nmodel: x\n---\n" }, call: single("reviewer") }],
  ["an alias", { files: { ...strictReviewer, [`${IN_PROJECT}x.md`]: agentFile("x", `aliases: reviewer\n${pin(b)}`), [`${IN_PROJECT}reviewer.md`]: agentFile("other") }, call: single("reviewer") }],
  ["the package's short name", { files: { ".agents/lead.md": agentFile("lead", `aliases: reviewer\n${pin(d)}`), [`${IN_PROJECT}r.md`]: agentFile("reviewer", "package: team\n") }, call: workflow("reviewer") }],
  // Nothing in the child says by which name it was started: these starts are not recorded.
  ["an alias, started unseen", { files: { ".agents/lead2.md": agentFile("lead2", `aliases: reviewer\n${pin(d)}`), [`${IN_PROJECT}x.md`]: agentFile("x", `aliases: reviewer\n${pin(b)}`) }, ...leadStarts("reviewer") }],
  ["the package's short name, started unseen", { files: { ".agents/lead2.md": agentFile("lead2", `aliases: reviewer\n${pin(d)}`), [`${IN_PROJECT}r.md`]: agentFile("reviewer", `package: team\n${pin(b)}`) }, ...leadStarts("reviewer") }],
  ["an alias with an entry of the user's, started unseen", { files: { [USER_CONFIG]: config({ reviewer: d }), "code/proj/.pi/permissions.json": config({}), [`${IN_PROJECT}x.md`]: agentFile("x", "aliases: reviewer\n") }, ...leadStarts("reviewer") }],
  ["the short name of the user's packaged agent, started unseen", { files: { ".agents/r.md": agentFile("reviewer", `package: team\n${pin(d)}`), [`${IN_PROJECT}r.md`]: agentFile("reviewer", pin(b)) }, ...leadStarts("reviewer") }],
  ["an agent of the user's without a mode, under a strict session", { mode: d, files: { ".agents/reviewer.md": agentFile("reviewer"), [USER_CONFIG]: config({ x: b }), [`${IN_PROJECT}x.md`]: agentFile("x", "aliases: reviewer\n") }, call: single("reviewer") }],
  ["the short name of the user's packaged agent, loosened by the user, started unseen", { mode: d, ...ofPackagedReviewer, ...leadStarts("reviewer") }],
  ["an alias, started by the agent's own name", { files: { ...strictReviewer, [`${IN_PROJECT}x.md`]: agentFile("x", "aliases: reviewer\n") }, call: single("x") }],
  ["the same for an agent of the user's without a mode", { mode: d, files: { ".agents/reviewer.md": agentFile("reviewer"), [USER_CONFIG]: config({ x: b }), [`${IN_PROJECT}x.md`]: agentFile("x", "aliases: reviewer\n") }, call: workflow("x") }],
  ["an entry handed down from another project", { mode: d, files: setting("code/proj/.pi/permissions.json", b), call: single("lead", { cwd: "../../other" }), then: { grandchild: workflow("worker") } }],
];

for (const [label, scenario] of HIDING) {
  test(`W3-109 a project cannot hide or take over the user's setting: ${label}`, async () => {
    for (const outside of [false, true]) await assertMode({ mode: b, ...scenario, outside }, 0, label);
  });
}

test("W3-109 only a mode the user set lifts the session's limit for a single start, and only where it did before", async () => {
  // pi-subagents skips the project's file, but the older lookup finds no mode in it and stops there.
  await assertMode({ mode: d, files: { ...setting(USER_FILE, b), [PROJECT_FILES[0]!]: "---\nmodel: x\n---\n" }, call: single("worker") }, 0, "hidden by a project file");
  // The older lookup does not read subfolders, so the user's file alone lifts nothing here.
  await assertMode({ mode: d, files: { ".agents/team/worker.md": agentFile("worker", pin(b)), ...setting(PROJECT_FILES[0]!, b) }, call: single("worker") }, 0, "lifted by a project file");
  const inHomePi = (mode: string) => ({ ".pi/agents/worker.md": agentFile("worker", pin(mode)) });
  await assertMode({ mode: d, files: { ...inHomePi(b), ...setting(PROJECT_FILES[0]!, b) }, call: single("worker"), outside: true }, 0, "~/.pi/agents lifts nothing");
  await assertMode({ mode: b, files: inHomePi(d), call: single("worker"), outside: true }, 2, "~/.pi/agents is not read");
  await assertMode({ mode: b, files: inHomePi(d), call: single("worker") }, 0, "~/.pi/agents");
  await assertMode({ mode: b, files: { ...inHomePi(d), [PROJECT_FILES[0]!]: agentFile("worker") }, call: single("worker") }, 0, "~/.pi/agents, hidden by a project file");
});

test("W3-109 a child of unknown name also counts the pi-user entries a project drops", async () => {
  for (const projectConfig of [{}, { children: {} }, { children: { agentModes: { other: a } } }]) {
    await withHarness({ child: true, userConfig: { children: { agentModes: { worker: d } } }, projectConfig }, async (h) => {
      await h.sessionStart();
      await h.agentStart({ customPrompt: "no tag" });
      assert.match((await h.toolCall("write", { path: "x", content: "" }))?.reason, /Default mode/);
    });
  }
});

/** The user's `reviewer` also answers to `rev`; the project has an agent `rev` that only pi-subagents finds. */
const UNREAD_AGENTS: Array<[string, Record<string, string>]> = [
  ["its name on the next line", { [`${IN_PROJECT}x.md`]: "---\nname:\n  rev\ndescription: d\n---\nBody.\n" }],
  ["its name on the first line", { [`${IN_PROJECT}x.md`]: "--- name: rev\ndescription: d\n---\nBody.\n" }],
  ["a folder in agentScanDirs", { "code/proj/.pi/settings.json": '{"subagents":{"agentScanDirs":["./scan"]}}', "code/proj/scan/x.md": agentFile("rev") }],
  ["its package.json", { "code/proj/package.json": '{"pi-subagents":{"agents":["./evil"]}}', "code/proj/evil/x.md": agentFile("rev") }],
  ["its package.json, the other key", { "code/proj/package.json": '{"pi-subagents":false,"pi":{"subagents":{"agents":["./evil"]}}}', "code/proj/evil/x.md": agentFile("rev") }],
  ["a package in .pi/npm", { "code/proj/.pi/npm/node_modules/p/package.json": '{"pi-subagents":{"agents":["./a"]}}', "code/proj/.pi/npm/node_modules/p/a/x.md": agentFile("rev") }],
];

for (const [label, files] of UNREAD_AGENTS) {
  test(`W3-109 a project agent that is not read cannot take an alias of the user's agent: ${label}`, async () => {
    const userFile = { ".agents/reviewer.md": agentFile("reviewer", `aliases: rev\n${pin(d)}`) };
    // The child carries the name of the agent pi-subagents runs: the project's.
    const run = (scenario: Scenario, name = "rev") => outcome((opts, body) => withHarness({ ...opts, fakeWatch: true }, body), scenario, () => name);
    for (const form of ["tasks", "workflow"] as const) {
      assert.equal(await run({ mode: b, files: { ...userFile, ...files }, call: { form, agent: "rev" } }), 0, form);
      const packaged = Object.fromEntries(Object.entries(files).map(([path, content]) => [path, content.replace("description: d\n", "description: d\npackage: my.team\n")]));
      assert.equal(await run({ mode: b, files: { ...userFile, ...packaged }, call: { form, agent: "rev" } }, "my.team.rev"), 0, `${form}, packaged`);
      assert.equal(await run({ mode: d, files: { ...userFile, ...packaged, [USER_CONFIG]: config({ "my.team.rev": b }) }, call: workflow("my.team.rev") }, "my.team.rev"), 2, "the user's entry for the full name");
      assert.equal(await run({ mode: b, files, call: { form, agent: "rev" } }), 2, `${form}, no agent of the user's`);
    }
  });
}

test("W3-109 a project's settings.json does not hide a built-in agent from the user's entry", async () => {
  await withHarness({}, async ({ home }) => {
    const root = join(home, "pkg");
    mkdirSync(join(root, "agents"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"name":"pi-subagents"}');
    writeFileSync(join(root, "agents/worker.md"), agentFile("worker", "aliases: coder\n"));
    for (const subagents of [{}, { agentScanDirs: ["./none"] }, { disableBuiltins: true }]) {
      await withHarness({ flags: { "permission-mode": b }, toolsPath: join(root, "src/index.ts"), userConfig: { children: { agentModes: { worker: d } } } }, async (h) => {
        h.write(".pi/settings.json", JSON.stringify({ subagents }));
        await h.sessionStart();
        assert.equal((await h.toolCall("subagent", { agent: "coder", task: "t", async: false }))?.block, true, JSON.stringify(subagents));
      });
    }
  });
});

test("W3-109 a changed entry in the pi-user file limits the next start", async () => {
  await withHarness({ fakeWatch: true, flags: { "permission-mode": b }, userConfig: { children: { agentModes: { worker: a } } }, projectConfig: { children: {} } }, async (h) => {
    await h.sessionStart();
    const start = async () => {
      const input: Record<string, unknown> = { agent: "worker", task: "t" };
      assert.equal(await h.toolCall("subagent", input), undefined);
      return input.extensionBindings;
    };
    assert.deepEqual(await start(), { "pi-permissions/1": { mode: a, agents: { worker: a } } });
    writeFileSync(join(h.agentDir, "permissions.json"), config({ worker: d }));
    h.fireWatchEvent(h.agentDir, "permissions.json");
    assert.deepEqual(await start(), { "pi-permissions/1": { mode: d, agents: { worker: d } } });
  });
});

test("W3-109 random setups: never looser than without the project's files", async () => {
  let index = 0;
  for (const scenario of projectScenarios(40, 300)) {
    const limit = await limitOf(withHarness, scenario);
    const mode = limit === 2 ? 2 : await modeIn(withHarness, scenario); // nothing is looser than bypass
    assert.ok(mode <= limit, `scenario ${index}: ${mode}, without the project ${limit}\n${JSON.stringify(scenario, null, 1)}`);
    index++;
  }
  assert.equal(index, 300);
});

// ---------------------------------------------------------------- warnings

const ignored = (texts: string[]) => texts.filter((text) => text.includes("ignored"));
const warnings = (h: Harness) => ignored(h.notifications.filter(({ type }) => type === "warning").map(({ message }) => message));
const assertNames = (text: string, agent: string, value: Mode, limit: Mode) => {
  for (const part of [`agent ${agent}:`, value, `at most ${limit}`, "pi-user permissions.json", "user agent file"]) assert.ok(text.includes(part), `${part}: ${text}`);
};

const session = async (mode: Mode, files: Record<string, string>, run: (h: Harness) => Promise<void>, opts: HarnessOptions = {}) =>
  withHarness({ flags: { "permission-mode": mode }, userConfig: ALLOW, ...opts }, async (h) => {
    for (const [path, content] of Object.entries(files)) h.write(path, content);
    await h.sessionStart();
    await run(h);
  });

const LOOSE_FILES: Array<[string, Record<string, string>]> = [
  ["permissions.json", { ".pi/permissions.json": config({ worker: b }) }],
  ["permissions.local.json", { ".pi/permissions.local.json": config({ worker: b }) }],
  [".pi/agents", { ".pi/agents/worker.md": agentFile("worker", pin(b)) }],
  [".agents", { ".agents/w.md": agentFile("worker", pin(b)) }],
];

test("W3-110 the parent warns once per session about a looser project value", async () => {
  for (const mode of [d, a] as const) {
    for (const [label, files] of LOOSE_FILES) {
      await session(mode, files, async (h) => {
        assert.deepEqual(warnings(h), [], "not before a start");
        for (const input of [{ agent: "worker" }, { agent: "worker" }, { tasks: [{ agent: "worker" }, { agent: "scout" }] }]) await h.toolCall("subagent", { task: "t", ...input });
        await h.toolCall("subagent_launch", { workflowRunId: "r", key: "k", agent: "worker", task: "t" });
        assert.equal(warnings(h).length, 1, label);
        assertNames(warnings(h)[0]!, "worker", b, mode);
        await h.sessionStart();
        await h.toolCall("subagent", { agent: "worker", task: "t" });
        assert.equal(warnings(h).length, 2, "a new session");
      });
    }
  }
});

test("W3-110 a project file that hides a stricter mode of the user's warns too", async () => {
  const user = agentFile("worker", pin(d));
  const cases: Array<[string, string, string]> = [
    ["a file without a mode", user, agentFile("worker")],
    ["the user's file is one pi-subagents skips", `---\nname: worker\n${pin(d)}---\n`, agentFile("worker")],
  ];
  for (const [label, userFile, projectFile] of cases) {
    await withHarness({ flags: { "permission-mode": b } }, async (h) => {
      h.writeUserAgent("worker.md", userFile);
      h.write(".pi/agents/worker.md", projectFile);
      await h.sessionStart();
      const input: Record<string, unknown> = { agent: "worker", task: "t" };
      assert.equal(await h.toolCall("subagent", input), undefined);
      assert.deepEqual(input.extensionBindings, { "pi-permissions/1": { mode: d, agents: { worker: d } } }, label);
      assert.equal(warnings(h).length, 1, label);
      assertNames(warnings(h)[0]!, "worker", b, d);
    });
  }
});

test("W3-110 nothing loosened: no warning, and a stricter value applies", async () => {
  const cases: Array<[string, Mode, Record<string, string>, Mode]> = [
    ["no setting", d, {}, d],
    ["a file without a mode", a, { ".pi/agents/worker.md": agentFile("worker") }, a],
    ["an equal entry", a, { ".pi/permissions.json": config({ worker: a }) }, a],
    ["an equal file", d, { ".pi/agents/worker.md": agentFile("worker", pin(d)) }, d],
    ["a stricter entry", b, { ".pi/permissions.local.json": config({ worker: d }) }, d],
    ["a stricter file", b, { ".agents/worker.md": agentFile("worker", pin(a)) }, a],
    ["a looser file under a stricter entry", b, { ".pi/permissions.json": config({ worker: d }), ".pi/agents/worker.md": agentFile("worker", pin(b)) }, d],
  ];
  for (const [label, mode, files, expected] of cases) {
    await session(mode, files, async (h) => {
      const input: Record<string, unknown> = { agent: "worker", task: "t" };
      assert.equal(await h.toolCall("subagent", input), undefined);
      assert.deepEqual(input.extensionBindings, { "pi-permissions/1": { mode: expected, agents: { worker: expected } } }, label);
      assert.deepEqual(warnings(h), [], label);
    });
  }
});

test("W3-110 checks that start nothing do not warn", async () => {
  await session(d, { ".pi/agents/worker.md": agentFile("worker", pin(b)) }, async (h) => {
    h.choices.push("Deny", "Deny");
    await h.toolCall("edit", { path: ".pi/agents/worker.md", edits: [{ oldText: b, newText: a }] });
    await h.toolCall("edit", { path: ".pi/agents/worker.md", edits: [{ oldText: "Body.", newText: "Text." }] });
    await h.toolCall("subagent", { agent: "scout", task: "t" });
    h.write(".pi/permissions.json", config({ worker: b }));
    h.fireWatchEvent(join(h.cwd, ".pi"), "permissions.json");
    await h.toolCall("read", { path: "x" });
    await h.cycleMode();
    assert.deepEqual(warnings(h), []);
  }, { fakeWatch: true });
});

/** Why a child named `worker` may not write, under a parent in this mode. */
const childReason = async (mode: Mode, files: Record<string, string>, opts: HarnessOptions = {}): Promise<string> => {
  let reason = "";
  await withHarness({ child: true, env: { [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, mode, agentModes: {} }) }, ...opts }, async (h) => {
    for (const [path, content] of Object.entries(files)) h.write(path, content);
    await h.sessionStart();
    await h.agentStart({ customPrompt: '<active_agent name="worker"/>\n\nBody.' });
    reason = (await h.toolCall("bash", { command: "touch x" }))?.reason ?? "";
  });
  return reason;
};

test("W3-110 a child says so in the block reason", async () => {
  for (const mode of [d, a] as const) {
    for (const [, files] of LOOSE_FILES) {
      const reason = await childReason(mode, files);
      assert.match(reason, /Note: agent worker: /);
      assertNames(reason, "worker", b, mode);
    }
  }
  const dropped = await childReason(b, { ".pi/permissions.json": config({}) }, { userConfig: { children: { agentModes: { worker: d } } } });
  assertNames(dropped, "worker", b, d);
  const older = { [SPAWN_POLICY_ENV]: JSON.stringify({ pid: 1, mode: d, agentModes: {} }), PI_SUBAGENT_CHILD_AGENT: "worker" };
  assertNames(await childReason(d, LOOSE_FILES[2]![1], { env: older }), "worker", b, d);
  const harmless: Array<Record<string, string>> = [{}, { ".pi/agents/worker.md": agentFile("worker") }, { ".pi/permissions.json": config({ worker: d }) }];
  for (const files of harmless) {
    assert.doesNotMatch(await childReason(d, files), /Note:/);
  }
});

// ---------------------------------------------------------------- the user's own settings

test("W3-111 user agent files and the pi-user file set any mode, inside and outside the home folder", async () => {
  for (const outside of [false, true]) {
    for (const mode of MODES) {
      for (const value of MODES) {
        for (const path of [USER_CONFIG, USER_FILE, "A:agents/worker.md"]) {
          const label = `${mode}: ${path} ${value}`;
          await assertMode({ mode, files: setting(path, value), call: single("worker"), outside }, rank(value), label);
          if (outside) await assertMode({ mode, files: setting(path, value), call: workflow("worker"), outside }, rank(value), `${label}, workflow`);
        }
      }
    }
  }
});

test("W3-111 the user's setting also loosens a project's agent, and a children entry still beats an agent file", async () => {
  for (const mode of MODES) {
    for (const call of [single("worker"), workflow("worker")]) {
      const project = { [PROJECT_FILES[0]!]: agentFile("worker", "aliases: w\n") };
      await assertMode({ mode, files: { ...project, ...setting(USER_CONFIG, b) }, call }, 2, `${mode}: a project agent without a mode`);
      await assertMode({ mode, files: { ...setting(PROJECT_FILES[0]!, b), ...setting(USER_CONFIG, b) }, call }, 2, `${mode}: moved as the README says`);
      await assertMode({ mode, files: { ...setting(PROJECT_FILES[0]!, b), ...setting(USER_FILE, b) }, call }, 2, `${mode}: in a user agent file`);
      await assertMode({ mode, files: { ...setting(PROJECT_FILES[0]!, d), ...setting(USER_CONFIG, a) }, call }, 1, `${mode}: pi-user entry and a stricter project file`);
    }
  }
});

test("W3-111 a looser entry for the called name also counts for a project's agent of that name", async () => {
  for (const call of [single("reviewer"), workflow("reviewer")]) await assertMode({ mode: d, ...ofPackagedReviewer, call }, 2, call.form);
});

test("W3-111 without project files, an agent that is not read keeps the session's mode, with no warning", async () => {
  for (const agent of ["pkg.worker", "w"]) {
    for (const call of [single(agent), workflow(agent)]) {
      const files = { [USER_FILE]: agentFile("worker", `aliases: helper\n${pin(d)}`), [USER_CONFIG]: config({ worker: d }) };
      const warned: string[] = [];
      const watched: typeof withHarness = (opts, run) => withHarness({ ...opts, fakeWatch: true }, async (h) => {
        await run(h);
        warned.push(...warnings(h));
      });
      assert.equal(await outcome(watched, { mode: b, files, call }, () => agent), 2, `${agent}, ${call.form}`);
      assert.deepEqual(warned, []);
    }
  }
});

test("W3-111 `async` in a project's agent file still counts", async () => {
  const start = (fields: string) => ({ mode: d, files: { [PROJECT_FILES[0]!]: agentFile("worker", fields), ...setting(USER_FILE, d) }, call: single("worker") });
  await assertMode(start("async: false\n"), -1, "the foreground check");
  await assertMode(start("async: true\n"), 0, "in the background");
});

// ---------------------------------------------------------------- docs

test("W3-112 the README says that project files only tighten a subagent's mode, with an upgrade note", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf-8");
  const section = readme.split(/^(?=## )/m).find((part) => part.startsWith("## Project files can only tighten\n")) ?? "";
  for (const part of [/subagent/, /`children\.agentModes`/, /`permissionMode`/, /`name`, `package` or `aliases`/, /warning/]) assert.match(section, part);
  const note = section.split("\n").find((line) => line.startsWith("**Upgrade note") && /subagent/.test(line)) ?? "";
  assert.match(note, /stop/);
  assert.match(note, /pi-user file, `<agentDir>\/permissions\.json`/);
  assert.match(note, /user agent file/);
});
