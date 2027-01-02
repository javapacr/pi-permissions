import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { boot, withHarness, type Harness } from "./harness.ts";
import { loadRules } from "../loader.ts";
import { renderRulesSection } from "../diagnostics.ts";

const BYPASS = { "permission-mode": "bypassPermissions" };
const SEED_COMMANDS = ["gh pr merge 12", "gh release create v1", "rm -rf build"];
const OPT_OUT = { useDefaults: { rules: false } };
const bash = (command: string) => ({ command });

const loadFor = (h: Harness) =>
  loadRules({ cwd: h.cwd, home: h.home, piUser: join(h.agentDir, "permissions.json") });

test("W2-01 gh pr merge, gh release and rm -rf prompt in bypass mode with no pi config", async () => {
  await withHarness({ flags: BYPASS }, async (h) => {
    await h.sessionStart();
    for (const command of SEED_COMMANDS) {
      h.choices.push("Allow now");
      assert.equal(await h.toolCall("bash", bash(command)), undefined, command);
    }
    assert.equal(h.dialogs.length, SEED_COMMANDS.length, "each command opened a dialog");
    assert.equal(await h.toolCall("bash", bash("echo hi")), undefined);
    assert.equal(h.dialogs.length, SEED_COMMANDS.length, "an ordinary command stays unprompted");
  });
});

test("W2-02 an allow rule does not silence the seed prompt; the seed-rules opt-out does", async () => {
  const allow = { permissions: { allow: ["Bash(gh pr merge *)"] } };
  await withHarness({ flags: BYPASS, userConfig: allow, projectConfig: allow }, async (h) => {
    await h.sessionStart();
    await h.toolCall("bash", bash("gh pr merge 12"));
    assert.equal(h.dialogs.length, 1, "allow rule in pi-user and pi-project still prompts");
  });
  await withHarness({ flags: BYPASS, userConfig: { ...allow, ...OPT_OUT } }, async (h) => {
    await h.sessionStart();
    assert.equal(await h.toolCall("bash", bash("gh pr merge 12")), undefined);
    assert.equal(h.dialogs.length, 0, "opt-out removes the prompt");
  });
});

test("W2-03 headless child: rm -rf dist denied by default, runs with the opt-out, floor still blocks", async () => {
  await withHarness({ child: true }, async (h) => {
    await h.sessionStart();
    const verdict = await h.toolCall("bash", bash("rm -rf dist"));
    assert.equal(verdict?.block, true, "ask fails closed in a child");
  });
  await withHarness({ child: true, userConfig: OPT_OUT }, async (h) => {
    await h.sessionStart();
    assert.equal(await h.toolCall("bash", bash("rm -rf dist")), undefined);
    const floor = await h.toolCall("bash", bash("cat ~/.ssh/id_rsa"));
    assert.equal(floor?.block, true, "safety floor still blocks");
    assert.match(floor!.reason, /safety floor/i);
  });
});

test("W2-04 every useDefaults form resolves per D10; rules:false drops the seed rules", async () => {
  const cases: Array<[string, unknown, { rules: boolean; floor: boolean }]> = [
    ["absent", undefined, { rules: true, floor: true }],
    ["true", true, { rules: true, floor: true }],
    ["false", false, { rules: false, floor: false }],
    ["{}", {}, { rules: true, floor: true }],
    ["rules:false", { rules: false }, { rules: false, floor: true }],
    ["floor:false", { floor: false }, { rules: true, floor: false }],
    ["both false", { rules: false, floor: false }, { rules: false, floor: false }],
    ["rules:true alone", { rules: true }, { rules: true, floor: true }],
    ["rules:true floor:false", { rules: true, floor: false }, { rules: true, floor: false }],
  ];
  for (const [label, value, expected] of cases) {
    await withHarness({ userConfig: value === undefined ? {} : { useDefaults: value } }, async (h) => {
      const loaded = await loadFor(h);
      assert.deepEqual(loaded.useDefaults, expected, label);
      assert.deepEqual(loaded.issues, [], label);
      const seeds = loaded.rules.filter((r) => r.action === "ask");
      assert.equal(seeds.length, expected.rules ? 3 : 0, label);
      assert.equal(loaded.sources.some((s) => s.scope === "pi-defaults"), expected.rules, label);
    });
  }
  for (const bad of ["no", 1, null, [], { rules: "x" }, { other: true }]) {
    await withHarness({ userConfig: { useDefaults: bad } }, async (h) => {
      const loaded = await loadFor(h);
      assert.deepEqual(loaded.useDefaults, { rules: true, floor: true }, JSON.stringify(bad));
      assert.equal(loaded.issues.length, 1, JSON.stringify(bad));
      assert.match(loaded.issues[0]!.message, /useDefaults/);
    });
  }
});

test("W2-05 useDefaults in pi-project or pi-local is ignored with an issue naming the scope", async () => {
  await withHarness({ flags: BYPASS, projectConfig: { useDefaults: false } }, async (h) => {
    h.write(".pi/permissions.local.json", JSON.stringify({ useDefaults: { rules: false } }));
    const loaded = await loadFor(h);
    assert.deepEqual(loaded.useDefaults, { rules: true, floor: true });
    assert.equal(loaded.issues.length, 2);
    assert.ok(loaded.issues.some((i) => /pi-project/.test(i.message)), "project scope named");
    assert.ok(loaded.issues.some((i) => /pi-local/.test(i.message)), "local scope named");

    await h.sessionStart();
    assert.match(h.statuses.find((s) => s.key === "permissions-rules")!.text!, /⚠2$/);
    await h.toolCall("bash", bash("rm -rf build"));
    assert.equal(h.dialogs.length, 1, "seed rule still prompts");
    const before = h.dialogs.length;
    const floor = await h.toolCall("bash", bash("rm -rf /"));
    assert.equal(floor?.block, true, "floor still applies");
    assert.match(floor!.reason, /Blocked by safety floor/);
    assert.equal(h.dialogs.length, before, "floor blocks without a dialog");
  });
});

test("W2-06 renderRulesSection lists pi-defaults with its three rules", async () => {
  await withHarness({}, async (h) => {
    const loaded = await loadFor(h);
    const lines = renderRulesSection({
      mode: "default",
      modeOrigin: "flag",
      rules: loaded.rules,
      issues: loaded.issues,
      sources: loaded.sources,
      watchedDirs: [],
      reloadPending: false,
      loadedAt: "2026-01-01T00:00:00.000Z",
    });
    const at = lines.findIndex((l) => l.includes("[pi-defaults (bundled)]"));
    assert.ok(at >= 0, lines.join("\n"));
    const section = lines.slice(at + 1, at + 4).join("\n");
    for (const spec of ["Bash(gh pr merge *)", "Bash(gh release *)", "Bash(rm -rf *)"]) {
      assert.ok(section.includes(spec), `${spec} listed under pi-defaults`);
    }
  });
});

const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

/** Copy the package (no node_modules/.git/.pi/.worktrees), mutate its bundled file, import index.ts. */
function importCopy(mutate: (bundled: string) => void): { status: number | null; stderr: string; signal: NodeJS.Signals | null } {
  const copy = mkdtempSync(join(tmpdir(), "piperm-w207-"));
  try {
    const excluded = new Set(["node_modules", ".git", ".pi", ".worktrees"]);
    cpSync(PACKAGE_DIR, copy, {
      recursive: true,
      filter: (src) => !excluded.has(src.slice(PACKAGE_DIR.length + 1).split("/")[0]!),
    });
    mutate(join(copy, "defaults", "permissions.json"));
    const run = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(join(copy, "index.ts"))})`],
      { encoding: "utf-8", timeout: 30_000 },
    );
    return { status: run.status, stderr: run.stderr, signal: run.signal };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

test("W2-07 a missing, unparsable or invalid bundled file fails extension load", () => {
  const intact = importCopy(() => {});
  assert.equal(intact.signal, null);
  assert.equal(intact.status, 0, `intact copy loads: ${intact.stderr}`);
  const broken: Array<[string, (f: string) => void, boolean]> = [
    ["broken JSON", (f) => writeFileSync(f, "{ not json"), false],
    ["deleted", (f) => rmSync(f), false],
    ["deny list", (f) => writeFileSync(f, JSON.stringify({ permissions: { deny: ["Bash(ls)"] } })), true],
    ["allow list", (f) => writeFileSync(f, JSON.stringify({ permissions: { allow: ["Bash(ls)"] } })), true],
    ["unknown key", (f) => writeFileSync(f, JSON.stringify({ permissions: { ask: ["Bash(ls)"] }, extra: 1 })), true],
    ["unparsable spec", (f) => writeFileSync(f, JSON.stringify({ permissions: { ask: ["Write(/x)"] } })), true],
  ];
  for (const [label, mutate, validation] of broken) {
    const run = importCopy(mutate);
    assert.equal(run.signal, null, label);
    assert.notEqual(run.status, 0, label);
    assert.match(run.stderr, /permissions\.json/, label);
    if (validation) assert.match(run.stderr, /invalid bundled defaults/, label);
  }
  const shipped = JSON.parse(readFileSync(join(PACKAGE_DIR, "defaults", "permissions.json"), "utf-8"));
  assert.deepEqual(Object.keys(shipped.permissions), ["ask"], "shipped file holds only ask rules");
});

test("W2-08 ask-rule dialog offers three options; a non-ask prompt keeps five", async () => {
  await withHarness({ flags: BYPASS }, async (h) => {
    await h.sessionStart();
    await h.toolCall("bash", bash("rm -rf build"));
    assert.deepEqual(h.dialogs[0]!.options, ["Allow now", "Allow for this session", "Deny"]);
  });
  await withHarness({ flags: { "permission-mode": "default" }, userConfig: OPT_OUT }, async (h) => {
    await h.sessionStart();
    await h.toolCall("bash", bash("npm test"));
    assert.deepEqual(h.dialogs[0]!.options, [
      "Allow now", "Allow for this session", "Allow in project directory",
      "Allow in global directory", "Deny",
    ]);
  });
});

function assertBundledReason(reason: string) {
  assert.match(reason, /Bash\(rm -rf \*\)/, "names the matched rule");
  assert.match(reason, /defaults[/\\]permissions\.json/, "names the source file");
  assert.ok(reason.includes('{"useDefaults":{"rules":false}}'), "names the opt-out");
  assert.doesNotMatch(reason, /allow rule/i);
  assert.doesNotMatch(reason, /bypass/i);
}

test("W2-09 headless-child and UI-less-parent reasons name the opt-out, no allow rule or bypass", async () => {
  await withHarness({ flags: BYPASS }, async (h) => {
    await h.sessionStart();
    const verdict = await h.toolCall("bash", bash("rm -rf dist"), false);
    assert.equal(verdict?.block, true);
    assertBundledReason(verdict!.reason);
  });
  await withHarness({ child: true }, async (h) => {
    await h.sessionStart();
    const verdict = await h.toolCall("bash", bash("rm -rf dist"));
    assert.equal(verdict?.block, true);
    assertBundledReason(verdict!.reason);
  });
});

test("W2-10 a user-written ask rule gives a reason without the opt-out, allow rule or bypass", async () => {
  const cfg = { permissions: { ask: ["Bash(echo *)"] } };
  await withHarness({ child: true, projectConfig: cfg }, async (h) => {
    await h.sessionStart();
    const verdict = await h.toolCall("bash", bash("echo hi"));
    assert.equal(verdict?.block, true);
    assert.match(verdict!.reason, /Bash\(echo \*\)/);
    assert.doesNotMatch(verdict!.reason, /useDefaults/);
    assert.doesNotMatch(verdict!.reason, /allow rule|bypass/i);
  });
});

test("W2-11 a user ask rule duplicating a bundled one does not name the opt-out", async () => {
  const dup = { permissions: { ask: ["Bash(rm -rf *)"] } };
  for (const scope of ["userConfig", "projectConfig"] as const) {
    await withHarness({ child: true, [scope]: dup }, async (h) => {
      await h.sessionStart();
      const verdict = await h.toolCall("bash", bash("rm -rf dist"));
      assert.equal(verdict?.block, true, scope);
      assert.doesNotMatch(verdict!.reason, /useDefaults/, scope);
    });
  }
});

test("W2-12 bundled reason says only the user can change it, still no allow rule or bypass", async () => {
  await withHarness({ child: true }, async (h) => {
    await h.sessionStart();
    const verdict = await h.toolCall("bash", bash("rm -rf dist"));
    assert.match(verdict!.reason, /only the user can change this; do not edit permission config yourself/);
    assert.doesNotMatch(verdict!.reason, /allow rule/i);
    assert.doesNotMatch(verdict!.reason, /bypass/i);
  });
});

test("W2-13 a session allow on an ask-rule match covers only that exact command", async () => {
  await withHarness({ flags: BYPASS }, async (h) => {
    await h.sessionStart();
    h.choices.push("Allow for this session");
    assert.equal(await h.toolCall("bash", bash("rm -rf build")), undefined);
    assert.equal(h.dialogs.length, 1);
    assert.equal(await h.toolCall("bash", bash("rm -rf build")), undefined);
    assert.equal(h.dialogs.length, 1, "same command runs without a dialog");
    await h.toolCall("bash", bash("rm -rf dist"));
    assert.equal(h.dialogs.length, 2, "a different command still prompts");
  });
});
