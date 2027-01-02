import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withHarness, type Harness, type HarnessOptions } from "./harness.ts";
import { getModeMeta, SHIFT_TAB_ORDER } from "../modes.ts";
import { SPAWN_POLICY_ENV, readSpawnPolicy } from "../spawn.ts";

const PROJECT = ".pi/permissions.json";
const LOCAL = ".pi/permissions.local.json";
const FILES = [PROJECT, LOCAL];
const OLD = "production-support";
const d = "default";
const a = "acceptEdits";
const b = "bypassPermissions";
/** No `defaultMode` key in the file. */
const UNSET = undefined;
const NOT_A_MODE = ["bogus", "Default", "plan", "", 7, true, null, { mode: d }, [d]];

const json = (defaultMode: unknown) => JSON.stringify({ defaultMode });

/** Starts a session with these `defaultMode` values in the pi-user file and the project's files. */
const session = (user: unknown, files: Record<string, unknown>, run: (h: Harness) => Promise<void>, opts: HarnessOptions = {}) =>
  withHarness({ ...(user === UNSET ? {} : { userConfig: { defaultMode: user } }), ...opts }, async (h) => {
    for (const [file, value] of Object.entries(files)) h.write(file, json(value));
    await h.sessionStart();
    await run(h);
  });

const warnings = (h: Harness) => h.notifications.filter(({ type }) => type === "warning").map(({ message }) => message);

/** The session's mode, by what it does with a write and a command; the status bar must agree. */
const modeOf = async (h: Harness): Promise<string> => {
  const isFree = async (tool: string, input: Record<string, unknown>) => (await h.toolCall(tool, input, false)) === undefined;
  const mode = (await isFree("bash", { command: "touch x" })) ? b : (await isFree("write", { path: "x", content: "" })) ? a : d;
  assert.equal(h.statuses.filter(({ key }) => key === "permissions").at(-1)?.text, `${getModeMeta(mode).status} ${getModeMeta(mode).label}`);
  return mode;
};

const assertIgnored = (h: Harness, file: string, value: unknown, baseline: string, label: string) => {
  const found = warnings(h).filter((text) => text.endsWith(`(${join(h.cwd, file)})`));
  assert.equal(found.length, 1, `${label}: one warning for ${file}`);
  const named = typeof value === "object" && value !== null ? "a list or object" : JSON.stringify(value);
  assert.ok(found[0]!.startsWith(`defaultMode: ${named} `), `${label}: ${found[0]}`);
  assert.ok(found[0]!.includes(`"${baseline}"`), `${label}: ${found[0]}`);
  assert.match(found[0]!, /ignored.*set defaultMode in the pi-user permissions\.json/);
  assert.match(h.statuses.filter(({ key }) => key === "permissions-rules").at(-1)!.text!, /⚠/);
};

/** The mode each project value gives, by the user's value; `-` in front: ignored, the user's mode applies. */
const TIGHTENS: Array<[user: string | undefined, baseline: string, results: Record<string, string>]> = [
  [d, d, { [d]: d, [a]: `-${d}`, [b]: `-${d}`, [OLD]: d }],
  [a, a, { [d]: d, [a]: a, [b]: `-${a}`, [OLD]: d }],
  [b, b, { [d]: d, [a]: a, [b]: b, [OLD]: d }],
  [UNSET, b, { [d]: d, [a]: a, [b]: b, [OLD]: d }],
  // The pi-user value is replaced, or is no mode itself: the built-in default is the baseline then.
  [OLD, d, { [d]: d, [a]: `-${d}`, [b]: `-${d}`, [OLD]: d }],
  ["bogus", b, { [d]: d, [a]: a, [b]: b, [OLD]: d }],
];

test("W3-113 a project or local defaultMode applies only if it is not looser than the user's", async () => {
  for (const file of FILES) {
    for (const [user, baseline, results] of TIGHTENS) {
      for (const [value, result] of Object.entries(results)) {
        const label = `user ${user}, ${file} ${value}`;
        await session(user, { [file]: value }, async (h) => {
          assert.equal(await modeOf(h), result.replace("-", ""), label);
          if (result.startsWith("-")) assertIgnored(h, file, value, baseline, label);
          else assert.deepEqual(warnings(h).filter((text) => text.includes("ignored")), [], label);
        });
      }
    }
  }
});

test("W3-113 a value that is no mode is ignored with a warning and leaves the user's mode", async () => {
  for (const file of FILES) {
    for (const [user, baseline] of TIGHTENS) {
      for (const value of NOT_A_MODE) {
        const label = `user ${user}, ${file} ${JSON.stringify(value)}`;
        await session(user, { [file]: value }, async (h) => {
          assert.equal(await modeOf(h), baseline, label);
          assertIgnored(h, file, value, baseline, label);
        });
      }
    }
  }
});

test("W3-113 an ignored value does not hide the other file's; with two valid ones the local file wins", async () => {
  const cases: Array<[user: string | undefined, project: unknown, local: unknown, mode: string, ignored: string[]]> = [
    [a, d, b, d, [LOCAL]],
    [a, b, d, d, [PROJECT]],
    [a, d, "bogus", d, [LOCAL]],
    [a, 7, d, d, [PROJECT]],
    [a, b, b, a, FILES],
    [a, b, "bogus", a, FILES],
    [d, a, b, d, FILES],
    // Compared with the user's mode, not with the other file.
    [a, d, a, a, []],
    [UNSET, d, b, b, []],
    [UNSET, d, a, a, []],
    [b, a, d, d, []],
    [UNSET, a, "bogus", a, [LOCAL]],
  ];
  for (const [user, project, local, mode, ignored] of cases) {
    const label = `user ${user}, project ${project}, local ${local}`;
    await session(user, { [PROJECT]: project, [LOCAL]: local }, async (h) => {
      assert.equal(await modeOf(h), mode, label);
      assert.equal(warnings(h).length, ignored.length, label);
      for (const file of ignored) assertIgnored(h, file, file === PROJECT ? project : local, user ?? b, label);
    });
  }
});

test("W3-113 a pi-user file that cannot be read sets no limit", async () => {
  await withHarness({}, async (h) => {
    writeFileSync(join(h.agentDir, "permissions.json"), '{"defaultMode":"default"');
    h.write(PROJECT, json(a));
    await h.sessionStart();
    assert.equal(await modeOf(h), a);
  });
});

test("W3-113 no combination is looser than the version before", async () => {
  const values = [UNSET, d, a, b, OLD, "bogus"];
  const before = (...scopes: unknown[]) => {
    const last = scopes.filter((value) => typeof value === "string").at(-1);
    return last === OLD ? d : SHIFT_TAB_ORDER.find((mode) => mode === last) ?? b;
  };
  for (const user of values) {
    for (const project of values) {
      for (const local of values) {
        await session(user, { [PROJECT]: project, [LOCAL]: local }, async (h) => {
          const mode = await modeOf(h);
          const old = before(user, project, local);
          assert.ok(SHIFT_TAB_ORDER.indexOf(mode) <= SHIFT_TAB_ORDER.indexOf(old), `user ${user}, project ${project}, local ${local}: ${old} became ${mode}`);
        });
      }
    }
  }
});

test("W3-113 a looser value written during the session warns and does not apply, then or at the next start", async () => {
  for (const file of FILES) {
    await session(d, { [PROJECT]: UNSET }, async (h) => {
      assert.equal(await modeOf(h), d);
      assert.deepEqual(warnings(h), []);
      h.write(file, json(b));
      h.fireWatchEvent(join(h.cwd, ".pi"), file.replace(".pi/", ""));
      assert.equal(await modeOf(h), d);
      assertIgnored(h, file, b, d, file);
      await h.sessionStart();
      assert.equal(await modeOf(h), d);
    }, { fakeWatch: true });
  }
});

test("W3-113 a foreground child is held to the same limit", async () => {
  await session(d, {}, async () => {
    assert.equal(readSpawnPolicy()?.mode, b);
    const opts = { systemPrompt: '<active_agent name="worker"/>\n\nBody.', env: { [SPAWN_POLICY_ENV]: process.env[SPAWN_POLICY_ENV]! } };
    for (const file of FILES) {
      for (const value of [b, "bogus"]) {
        await session(d, { [file]: value }, async (child) => {
          await child.agentStart({ customPrompt: opts.systemPrompt });
          assert.match((await child.toolCall("bash", { command: "touch x" }))?.reason, /Default mode/);
          assert.equal(readSpawnPolicy()?.mode, d);
        }, opts);
      }
    }
  }, { flags: { "dangerously-skip-permissions": true } });
});

test("W3-114 flags, the picker and the cycle key still set any mode", async () => {
  const strict = { [PROJECT]: d, [LOCAL]: b };
  for (const user of [d, a]) {
    await session(user, strict, async (h) => assert.equal(await modeOf(h), b), { flags: { "dangerously-skip-permissions": true } });
    for (const mode of SHIFT_TAB_ORDER) {
      await session(user, strict, async (h) => assert.equal(await modeOf(h), mode), { flags: { "permission-mode": mode } });
      await session(user, strict, async (h) => {
        const { label, description } = getModeMeta(mode);
        h.choices.push(`${label} — ${description}`);
        await h.permissionsCommand();
        assert.equal(await modeOf(h), mode);
      });
    }
    await session(user, strict, async (h) => {
      for (const mode of [d, a, b, d]) {
        assert.equal(await modeOf(h), mode);
        await h.cycleMode();
      }
    });
  }
});

test("W3-114 an unknown --permission-mode falls back to the limited mode", async () => {
  const flags = { "permission-mode": "yolo" };
  for (const [files, mode] of [[{ [PROJECT]: b }, a], [{ [LOCAL]: "bogus" }, a], [{ [PROJECT]: d, [LOCAL]: b }, d]] as const) {
    await session(a, files, async (h) => {
      assert.equal(await modeOf(h), mode);
      assert.ok(warnings(h).includes(`Unknown --permission-mode "yolo" — using ${getModeMeta(mode).label}`));
    }, { flags });
  }
});

test("W3-115 the README says that a project defaultMode can only tighten, with an upgrade note", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf-8");
  const section = (heading: string) => readme.split(/^(?=##+ )/m).find((part) => part.startsWith(`${heading}\n`)) ?? "";
  const limit = section("## Project files can only tighten");
  assert.match(limit, /`defaultMode`/);
  assert.match(limit, /`\.pi\/permissions\.json`.*`\.pi\/permissions\.local\.json`/);
  const note = limit.split("\n").find((line) => line.startsWith("**Upgrade note")) ?? "";
  assert.match(note, /`defaultMode` looser than yours stops working/);
  assert.match(note, /pi-user file.*`<agentDir>\/permissions\.json`/);
  assert.match(section("### Mode resolution at startup"), /\(#project-files-can-only-tighten\)/);
});
