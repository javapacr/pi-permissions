/**
 * #25: the kernel limits the length of the path it is given, not of the place a
 * link leads to. A short path can reach a folder whose own path is too long to
 * look up, and a link in there can lead anywhere, so the floor blocks it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isTooDeepToResolve } from "../safety.ts";
import { withHarness, type Harness } from "./harness.ts";

const TOOLS = ["read", "edit", "write", "grep", "find", "ls"];

/** `<cwd>/docs` leads to a folder over the path limit that holds links into `~/.ssh`. */
function plant(h: Harness) {
  mkdirSync(join(h.home, ".ssh"));
  writeFileSync(join(h.home, ".ssh", "id_rsa"), "secret");
  const home = realpathSync.native(h.home);
  // Steps down with cd, because no single call accepts the full path.
  const script = `
    d=$(printf 'd%.0s' $(seq 240))
    cd "$1"; for i in $(seq 6); do mkdir $d; cd $d; done
    ln -s "$2/.ssh/id_rsa" abs; ln -s "$2/.ssh/new" fresh; ln -s "$2" home
    echo hi > plain
    cd "$1"
    # half stays under the limit of 1024 bytes for temp folders up to about 400 characters.
    n=$(( (900 - \${#1}) / 241 ))
    ln -s $(for i in $(seq $n); do printf "$d/"; done) half
    cd half/; ln -s $(for i in $(seq $((6 - n))); do printf "$d/"; done) rest
    cd "$1"; ln -s half/rest docs`;
  execFileSync("bash", ["-c", script, "bash", h.cwd, home], { stdio: ["ignore", "ignore", "inherit"] });
}

test("#25 every path tool blocks a link that leads past the kernel's path limit", { skip: process.platform !== "darwin" && "macOS path limit" }, async () => {
  await withHarness({}, async (h) => {
    plant(h);
    assert.equal(readFileSync(join(h.cwd, "docs", "abs"), "utf8"), "secret", "fixture: the short path opens the secret");
    for (const name of ["abs", "fresh", "home", "home/.ssh/id_rsa", "plain"]) {
      assert.equal(isTooDeepToResolve(join(h.cwd, "docs", name)), true, name);
      for (const tool of TOOLS) {
        const verdict = await h.toolCall(tool, { pattern: "x", path: `docs/${name}` });
        assert.match(String(verdict?.reason), /safety floor/, `${tool} docs/${name}`);
      }
    }
    assert.ok(!existsSync(join(h.home, ".ssh", "new")));
  });
});

test("#25 grep and find above a protected folder that lies past the limit block", { skip: process.platform !== "darwin" && "macOS path limit" }, async () => {
  await withHarness({}, async (h) => {
    plant(h);
    h.write(".pi/permissions.json", JSON.stringify({ protectedPaths: [join(h.cwd, "docs")] }));
    for (const tool of ["grep", "find"]) {
      for (const path of [".", "d".repeat(240), "half"]) {
        const verdict = await h.toolCall(tool, { pattern: "x", path });
        assert.match(String(verdict?.reason), /contains protected path/, `${tool} ${path}`);
      }
    }
  });
});

test("#25 ordinary, missing and looping paths are not too deep", async () => {
  await withHarness({}, async (h) => {
    mkdirSync(join(h.cwd, "a"));
    for (const path of ["a", "a/missing/x", "missing", "../..", "/"]) {
      assert.equal(isTooDeepToResolve(join(h.cwd, path)), false, path);
    }
    assert.equal(await h.toolCall("ls", { path: "a" }), undefined);
  });
});

test("#25 a plain file stays free when only another spelling of its path is over the limit", async () => {
  await withHarness({}, async (h) => {
    let dir = realpathSync.native(h.cwd);
    while (Buffer.byteLength(dir) < 480) dir = join(dir, "\uD55C\uAE00\uD3F4\uB354".repeat(4)); // Hangul: about 2.5 times longer in NFD
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "notes.txt");
    writeFileSync(file, "hi");
    assert.ok(Buffer.byteLength(file.normalize("NFD")) > 1024, "fixture");
    for (const tool of ["read", "grep", "ls"]) assert.equal(await h.toolCall(tool, { pattern: "x", path: file }), undefined, tool);
  });
});
