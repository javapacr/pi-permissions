/**
 * Regression for #6: the read safety floor must see the same path pi's own
 * tools resolve. pi's tool path resolution (resolveToCwd → normalizePath in
 * @earendil-works/pi-coding-agent dist/utils/paths.js, 0.87.1) strips a
 * leading `@`, joins (not resolves) `~/` onto home, normalizes Unicode
 * spaces and decodes `file://` URLs. Each case below names a protected file
 * pi would read, edit or write.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { boot, type Harness } from "./harness.ts";
import { canonicalize } from "../canonicalize.ts";
import { expandHome } from "../safety.ts";
import { BUNDLED_DEFAULTS_FILE } from "../defaults.ts";

async function withHarness(fn: (h: Harness) => Promise<void>, opts: Parameters<typeof boot>[0] = {}) {
  const h = boot(opts);
  try {
    await fn(h);
  } finally {
    h.dispose();
  }
}

const blocked = async (h: Harness, tool: string, input: Record<string, unknown>) => {
  const verdict = await h.toolCall(tool, input);
  assert.equal(verdict?.block, true, `must block: ${tool} ${JSON.stringify(input)}`);
  assert.match(String(verdict?.reason), /safety floor/i, `reason must cite safety floor: ${JSON.stringify(verdict)}`);
};

test("FIX6-01 read @~/.ssh/id_rsa is blocked by the safety floor", async () => {
  await withHarness(async (h) => {
    await blocked(h, "read", { path: "@~/.ssh/id_rsa" });
  });
});

test("FIX6-02 read ~//.aws/credentials is blocked by the safety floor", async () => {
  await withHarness(async (h) => {
    await blocked(h, "read", { path: "~//.aws/credentials" });
  });
});

test("FIX6-03 @-prefixed absolute and file:// paths to protected files are blocked", async () => {
  await withHarness(async (h) => {
    const home = process.env.HOME!;
    await blocked(h, "read", { path: `@${join(home, ".ssh/id_rsa")}` });
    await blocked(h, "read", { path: pathToFileURL(join(home, ".aws/credentials")).href });
    await blocked(h, "edit", { path: "@~/.zshrc", oldText: "a", newText: "b" });
    await blocked(h, "write", { path: "~//.netrc", content: "x" });
  });
});

test("FIX6-04 canonicalize resolves tool paths the way pi's normalizePath does", () => {
  const opts = { cwd: "/work", home: "/home/u" };
  const path = (p: string) => canonicalize("read", { path: p }, opts).path;
  assert.equal(path("@~/.ssh/id_rsa"), "/home/u/.ssh/id_rsa");
  assert.equal(path("~//.aws/credentials"), "/home/u/.aws/credentials");
  assert.equal(path("@rel/f"), "/work/rel/f");
  assert.equal(path("@/etc/hosts"), "/etc/hosts");
  assert.equal(path("file:///home/u/.netrc"), "/home/u/.netrc");
  assert.equal(path("~/.ssh/id\u00A0rsa"), "/home/u/.ssh/id rsa");
  assert.equal(path("~"), "/home/u");
  assert.equal(path("@~"), "/home/u");
});

test("FIX6-07 @ and file:// spellings of the bundled defaults file are self-protected", async () => {
  await withHarness(async (h) => {
    const spellings = [`@${BUNDLED_DEFAULTS_FILE}`, pathToFileURL(BUNDLED_DEFAULTS_FILE).href];
    for (const path of spellings) {
      await blocked(h, "edit", { path, oldText: "a", newText: "b" });
      await blocked(h, "write", { path, content: "{}" });
    }
  });
});

test("FIX6-08 a Unicode-space spelling of a protected path is blocked for read, edit and write", async () => {
  await withHarness(
    async (h) => {
      const path = "~/my\u00A0dir/f";
      await blocked(h, "read", { path });
      await blocked(h, "edit", { path, oldText: "a", newText: "b" });
      await blocked(h, "write", { path: `@${path}`, content: "x" });
    },
    { projectConfig: { protectedPaths: ["~/my dir"] } },
  );
});

test("FIX6-06 a malformed file:// config entry keeps the safety floor installed", async () => {
  const bad = ["file://evil/x", "file:///a%2Fb"];
  await withHarness(
    async (h) => {
      await blocked(h, "read", { path: "~/.ssh/id_rsa" });
      await blocked(h, "bash", { command: "rm -rf /" });
    },
    { projectConfig: { protectedPaths: bad, safety: { criticalDeletePaths: bad } } },
  );
});

test("FIX6-05 expandHome joins ~/ onto home like pi's normalizePath", () => {
  assert.doesNotThrow(() => expandHome("file://evil/x", "/home/u"));
  assert.equal(expandHome("~//x", "/home/u"), "/home/u/x");
  assert.equal(expandHome("~/x", "/home/u"), "/home/u/x");
  assert.equal(expandHome("~", "/home/u"), "/home/u");
});
