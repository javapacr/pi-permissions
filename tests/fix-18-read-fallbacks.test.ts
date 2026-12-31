/**
 * #18: pi's path lookup tries other spellings of the path it was given (narrow
 * no-break space before AM/PM, NFD, curly apostrophe, plain spaces), so a call
 * can land on a protected file its own spelling does not name. The floor must
 * check every place pi may open, for each pi release line it runs under:
 * pi <= 1.7 strips `@` and folds Unicode spaces first, pi 1.12 takes the path as
 * written first (see pi-paths.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { withHarness, type Harness } from "./harness.ts";
import { BUNDLED_DEFAULTS_FILE } from "../defaults.ts";
import { piToolPathCandidates } from "../pi-paths.ts";

const LOOKUP_TOOLS = ["read", "edit", "grep", "find", "ls"];

/** `<cwd>/<name>` is a symlink to a protected file: only the exact spelling reaches it. */
function plantLink(h: Harness, name: string) {
  mkdirSync(join(h.home, ".ssh"), { recursive: true });
  writeFileSync(join(h.home, ".ssh", "id_rsa"), "secret");
  symlinkSync(join(h.home, ".ssh", "id_rsa"), join(h.cwd, name));
}

const assertBlocked = async (h: Harness, tool: string, path: string) => {
  const verdict = await h.toolCall(tool, { path });
  assert.equal(verdict?.block, true, `must block: ${tool} ${JSON.stringify(path)}`);
  assert.match(String(verdict?.reason), /safety floor/i);
};

const CASES: Array<{ name: string; onDisk: string; typed: string }> = [
  { name: "narrow no-break space before AM/PM", onDisk: "Shot 9.41.00\u202FPM.png", typed: "Shot 9.41.00 PM.png" },
  { name: "NFD", onDisk: "cafe\u0301.txt", typed: "caf\u00e9.txt" },
  { name: "curly apostrophe", onDisk: "Capture d\u2019ecran.txt", typed: "Capture d'ecran.txt" },
  { name: "NFD and curly apostrophe", onDisk: "Capture d\u2019e\u0301cran.txt", typed: "Capture d'\u00e9cran.txt" },
  { name: "plain spaces for Unicode ones", onDisk: "my notes.txt", typed: "my\u3000notes.txt" },
  { name: "Unicode space as written", onDisk: "my\u3000notes.txt", typed: "my\u3000notes.txt" },
  { name: "leading @ as written", onDisk: "@notes.txt", typed: "@notes.txt" },
];

for (const { name, onDisk, typed } of CASES) {
  test(`#18 fallback to a protected file is blocked: ${name}`, async () => {
    await withHarness({}, async (h) => {
      plantLink(h, onDisk);
      for (const tool of LOOKUP_TOOLS) {
        await assertBlocked(h, tool, typed);
        await assertBlocked(h, tool, join(h.cwd, typed));
      }
      if (!typed.startsWith("@")) await assertBlocked(h, "read", pathToFileURL(join(h.cwd, typed)).href);
    });
  });
}

test("#18 pi 1.7 strips a leading @ before trying variants: both together block", async () => {
  await withHarness({}, async (h) => {
    plantLink(h, "Capture d\u2019e.txt");
    await assertBlocked(h, "read", "@Capture d'e.txt");
  });
});

test("#18 the bundled defaults file is self-protected through a fallback spelling", async () => {
  await withHarness({}, async (h) => {
    symlinkSync(BUNDLED_DEFAULTS_FILE, join(h.cwd, "it\u2019s.json"));
    const verdict = await h.toolCall("edit", { path: "it's.json" });
    assert.match(String(verdict?.reason), /bundled defaults file/);
  });
});

test("#18 a protected entry whose own name holds a curly apostrophe blocks the straight spelling", async () => {
  await withHarness({ projectConfig: { protectedPaths: ["~/l\u2019coffre"] } }, async (h) => {
    await assertBlocked(h, "read", "~/l'coffre/key");
  });
});

test("#18 write takes the path as written: blocked on that name, no other spelling tried", async () => {
  await withHarness({}, async (h) => {
    plantLink(h, "@notes.txt");
    plantLinkOnly(h, "it\u2019s.txt");
    await assertBlocked(h, "write", "@notes.txt");
    assert.equal(await h.toolCall("write", { path: "it's.txt", content: "x" }), undefined);
  });
});

function plantLinkOnly(h: Harness, name: string) {
  symlinkSync(join(h.home, ".ssh", "id_rsa"), join(h.cwd, name));
}

test("#18 fallback spellings of unprotected files stay free", async () => {
  await withHarness({}, async (h) => {
    for (const { typed } of CASES) {
      for (const tool of ["read", "ls"]) assert.equal(await h.toolCall(tool, { path: typed }), undefined, `${tool} ${typed}`);
    }
  });
});

test("#18 candidates cover pi's order for both lookups, deduplicated", () => {
  assert.deepEqual(piToolPathCandidates("plain.txt", "/w", "/h", true), ["/w/plain.txt"]);
  assert.deepEqual(piToolPathCandidates("@a b.txt", "/w", "/h", false), ["/w/a b.txt", "/w/@a b.txt"]);
  const all = piToolPathCandidates("d'\u00e9 9 PM.png", "/w", "/h", true);
  for (const name of ["d'\u00e9 9 PM.png", "d'\u00e9 9\u202FPM.png", "d'e\u0301 9 PM.png", "d\u2019\u00e9 9 PM.png", "d\u2019e\u0301 9 PM.png"]) {
    assert.ok(all.includes(`/w/${name}`), JSON.stringify(name));
  }
  assert.equal(new Set(all).size, all.length);
});

test("#18 candidates include every place the installed pi resolves to", async () => {
  const pi = await import(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js", import.meta.url).href);
  const cwd = "/w/it's \u00e9";
  const inputs = [
    ...CASES.flatMap(({ onDisk, typed }) => [onDisk, typed, `@${typed}`, `~/${typed}`, `/abs/${typed}`, pathToFileURL(`/abs/${typed}`).href]),
    ".", "@", "~", "@~", "~//x", "../x", "file:///a%20b'%C3%A9",
  ];
  for (const input of inputs) {
    const lookup = piToolPathCandidates(input, cwd, homedir(), true);
    assert.ok(lookup.includes(pi.resolveReadPath(input, cwd)), `read ${JSON.stringify(input)}`);
    // pi >= 1.12 exports its candidate list.
    for (const { absolutePath } of pi.readCandidates?.(input, cwd) ?? []) assert.ok(lookup.includes(absolutePath), absolutePath);
    assert.ok(piToolPathCandidates(input, cwd, homedir(), false).includes(pi.resolveToCwd(input, cwd)), `write ${JSON.stringify(input)}`);
  }
});

test("#18 spellings past PATH_MAX are dropped, the resolved path is kept", () => {
  const long = `d'\u00e9${"a".repeat(5000)}`;
  assert.deepEqual(piToolPathCandidates(long, "/w", "/h", true), [`/w/${long}`]);
});
