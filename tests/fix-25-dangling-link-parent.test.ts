/**
 * #25: a dangling symlink decides where a write lands, and the kernel resolves
 * its target from the link's real folder, one component at a time. The floor
 * must follow it the same way.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSafetyFloor, realpathLenient } from "../safety.ts";
import { withHarness } from "./harness.ts";

/** Write through `path` for real; returns whether `landed` now exists, and removes it. */
function writeLands(path: string, landed: string): boolean {
  writeFileSync(path, "x");
  const hit = existsSync(landed);
  rmSync(landed, { force: true });
  return hit;
}

test("#25 write through a dangling relative symlink inside a symlinked folder blocks", async () => {
  await withHarness({}, async (h) => {
    mkdirSync(join(h.home, ".ssh"));
    mkdirSync(join(h.home, "deep", "dir"), { recursive: true });
    symlinkSync("../../.ssh/authorized_keys", join(h.home, "deep", "dir", "new"));
    symlinkSync(join(h.home, "deep", "dir"), join(h.cwd, "link"), "dir");
    assert.ok(writeLands(join(h.cwd, "link", "new"), join(h.home, ".ssh", "authorized_keys")), "fixture");
    for (const tool of ["write", "edit", "read"]) {
      const verdict = await h.toolCall(tool, { path: "link/new" });
      assert.match(String(verdict?.reason), /of protected path ~\/\.ssh/, tool);
    }
  });
});

function withRoot(fn: (root: string) => void) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "piperm-25-")));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("#25 realpathLenient names the file a write through a dangling link creates", () => {
  withRoot((root) => {
    for (const dir of ["real/sub", "far/x/dir", "cwd"]) mkdirSync(join(root, dir), { recursive: true });
    const link = (target: string, at: string) => symlinkSync(target, join(root, at));
    link("../far/x/dir", "cwd/folder");
    link("../../../real/a", "far/x/dir/relative");
    link(join(root, "real", "sub"), "cwd/hop");
    link("hop/../b", "cwd/dotdot"); // `..` leaves the hop's real folder, not cwd
    link("folder/chain", "cwd/first");
    link("../../../real/c", "far/x/dir/chain");
    const cases: Array<[string, string]> = [
      ["cwd/folder/relative", "real/a"],
      ["cwd/dotdot", "real/b"],
      ["cwd/first", "real/c"],
    ];
    for (const [path, landed] of cases) {
      assert.ok(writeLands(join(root, path), join(root, landed)), `fixture: ${path}`);
      assert.equal(realpathLenient(join(root, path)), join(root, landed), path);
      assert.equal(realpathLenient(join(root, path, "x", "y")), join(root, landed, "x", "y"), `${path} with a missing tail`);
    }
  });
});

test("#25 a protected entry that is such a link guards its real target", () => {
  withRoot((root) => {
    for (const dir of ["real", "far/x/dir", "home"]) mkdirSync(join(root, dir), { recursive: true });
    symlinkSync("../far/x/dir", join(root, "home", "conf"));
    symlinkSync("../../../real/token", join(root, "far", "x", "dir", "token"));
    const entry = join(root, "home", "conf", "token");
    const floor = makeSafetyFloor({
      home: join(root, "home"), protectedPaths: [entry], blockPatterns: [], criticalDeletePaths: [], cwd: root,
      selfProtectedFile: entry,
    });
    const write = (path: string) => floor({ spec: "", family: "path", tool: "Write", piTool: "write", path });
    assert.match(String(write(join(root, "real", "token"))?.reason), /bundled defaults file/);
    const read = floor({ spec: "", family: "path", tool: "Read", piTool: "read", path: join(root, "real", "token") });
    assert.match(String(read?.reason), /of protected path/);
    assert.equal(write(join(root, "real", "other")), undefined);
  });
});

test("#25 the self-protected file blocks when it is reached through such a link", () => {
  withRoot((root) => {
    for (const dir of ["real", "far/x/dir", "cwd"]) mkdirSync(join(root, dir), { recursive: true });
    symlinkSync("../far/x/dir", join(root, "cwd", "folder"));
    symlinkSync("../../../real/defaults.json", join(root, "far", "x", "dir", "link"));
    const floor = makeSafetyFloor({
      home: root, protectedPaths: [], blockPatterns: [], criticalDeletePaths: [], cwd: root,
      selfProtectedFile: join(root, "real", "defaults.json"),
    });
    const path = join(root, "cwd", "folder", "link");
    assert.match(String(floor({ spec: "", family: "path", tool: "Write", piTool: "write", path })?.reason), /bundled defaults file/);
  });
});

test("#25 link loops and long link chains end quickly", () => {
  withRoot((root) => {
    symlinkSync("b", join(root, "a"));
    symlinkSync("a", join(root, "b"));
    symlinkSync(`${"x/../".repeat(180)}self`, join(root, "self"));
    for (let i = 0; i < 15; i++) symlinkSync(`${"x/".repeat(190)}${"../".repeat(190)}deep${i + 1}`, join(root, `deep${i}`));
    mkdirSync(join(root, "y/".repeat(190)), { recursive: true });
    for (let i = 0; i < 38; i++) symlinkSync(`${"y/".repeat(190)}${"../".repeat(190)}real${i + 1}`, join(root, `real${i}`));
    const start = performance.now();
    for (const name of ["a", "a/x", "self", "deep0", "real0"]) assert.ok(realpathLenient(join(root, name)).startsWith("/"), name);
    assert.ok(performance.now() - start < 1500, "bounded walk");
  });
});

test("#25 a dangling link up out of the data volume lands where the kernel puts it", { skip: process.platform !== "darwin" && "macOS only" }, () => {
  withRoot((root) => {
    // Users is also shown at `/`, so its parent is `/`; usr exists only on the volume, so its parent is the volume.
    const ups = ["/System/Volumes/Data/Users/../..", "/System/Volumes/Data/usr/..", "/System/Volumes/Data/usr/../../Data", "/System/Volumes/Data/usr/local/../..", "/System/Volumes/Data/usr/local/../../..",
      "/\u017Fystem/Volumes/Data/Users/../System/Volumes/Data"];
    for (const [i, up] of ups.entries()) {
      const link = join(root, `up${i}`);
      symlinkSync(`${up}${root}/made`, link);
      assert.ok(writeLands(link, join(root, "made")), `fixture: ${up}`);
      assert.equal(realpathLenient(link), join(root, "made"), up);
    }
  });
});
