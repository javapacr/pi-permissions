/**
 * Bug #11: Edit/Write of the bundled defaults file must be blocked however
 * the path reaches it — through a symlinked directory, or (on a
 * case-insensitive filesystem) through a case-folded spelling.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCaseInsensitiveFs, makeSafetyFloor, realpathLenient } from "../safety.ts";
import type { CanonicalTarget } from "../types.ts";

const pathTarget = (tool: "Read" | "Edit" | "Write", path: string): CanonicalTarget => ({
  spec: `${tool}(${path})`, family: "path", tool, piTool: tool.toLowerCase(), path,
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "piperm-b11-"));
  const pkg = join(root, "agent", "git", "pi-permissions");
  mkdirSync(join(pkg, "defaults"), { recursive: true });
  const bundled = join(pkg, "defaults", "permissions.json");
  writeFileSync(bundled, "{}");
  const floor = makeSafetyFloor({
    home: join(root, "home"), protectedPaths: [], blockPatterns: [], criticalDeletePaths: [],
    selfProtectedFile: bundled, cwd: root,
  });
  return { root, pkg, bundled, floor, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

/** Probe the temp filesystem itself: does an upper-cased spelling name the same file? */
function caseInsensitive(file: string): boolean {
  try {
    const a = statSync(file);
    const b = statSync(file.toUpperCase());
    return a.ino === b.ino && a.dev === b.dev;
  } catch {
    return false;
  }
}

test("#11 the exact bundled path still blocks Edit/Write and lets Read through", () => {
  const f = fixture();
  try {
    for (const tool of ["Edit", "Write"] as const) {
      const verdict = f.floor(pathTarget(tool, f.bundled));
      assert.equal(verdict?.blocked, true, tool);
      assert.match(verdict!.reason!, /bundled defaults file/);
    }
    assert.equal(f.floor(pathTarget("Read", f.bundled)), undefined);
  } finally {
    f.dispose();
  }
});

test("#11 a path through a symlinked directory blocks Edit/Write of the bundled file", () => {
  const f = fixture();
  try {
    const link = join(f.root, "profile-git");
    symlinkSync(join(f.root, "agent", "git"), link, "dir");
    const viaLink = join(link, "pi-permissions", "defaults", "permissions.json");
    assert.equal(realpathSync(viaLink), realpathSync(f.bundled), "fixture: the link reaches the bundled file");
    for (const tool of ["Edit", "Write"] as const) {
      assert.equal(f.floor(pathTarget(tool, viaLink))?.blocked, true, `${tool} via symlink`);
    }
    // A symlink to the file itself.
    const fileLink = join(f.root, "defaults-link.json");
    symlinkSync(f.bundled, fileLink);
    assert.equal(f.floor(pathTarget("Write", fileLink))?.blocked, true, "Write via file symlink");
    // A sibling file the link reaches stays editable.
    const sibling = join(link, "pi-permissions", "defaults", "other.json");
    assert.equal(f.floor(pathTarget("Write", sibling)), undefined, "sibling not blocked");
  } finally {
    f.dispose();
  }
});

test("#11 a case-folded path blocks Edit/Write exactly when the filesystem is case-insensitive", () => {
  const f = fixture();
  try {
    const folded = join(f.pkg, "DEFAULTS", "Permissions.JSON");
    const insensitive = caseInsensitive(f.bundled);
    for (const tool of ["Edit", "Write"] as const) {
      const verdict = f.floor(pathTarget(tool, folded));
      if (insensitive) assert.equal(verdict?.blocked, true, `${tool} case-folded on a case-insensitive fs`);
      else assert.equal(verdict, undefined, `${tool} case-folded on a case-sensitive fs names another file`);
    }
  } finally {
    f.dispose();
  }
});

test("#11 a not-yet-existing file is compared through its nearest existing ancestor", () => {
  const f = fixture();
  try {
    rmSync(f.bundled);
    const link = join(f.root, "profile-git");
    symlinkSync(join(f.root, "agent", "git"), link, "dir");
    const viaLink = join(link, "pi-permissions", "defaults", "permissions.json");
    assert.equal(f.floor(pathTarget("Write", viaLink))?.blocked, true, "Write recreating the deleted bundled file via symlink");
    const missingDir = join(link, "pi-permissions", "nope", "permissions.json");
    assert.equal(f.floor(pathTarget("Write", missingDir)), undefined, "a different missing path passes");
  } finally {
    f.dispose();
  }
});

test("#11 a dangling symlink at the deleted bundled path blocks Write (the write would recreate it)", () => {
  const f = fixture();
  try {
    rmSync(f.bundled);
    const link = join(f.root, "dangling.json");
    symlinkSync(f.bundled, link);
    assert.equal(f.floor(pathTarget("Write", link))?.blocked, true);
  } finally {
    f.dispose();
  }
});

test("#11 a hard link to the bundled file blocks Edit/Write", () => {
  const f = fixture();
  try {
    const hard = join(f.root, "hard.json");
    linkSync(f.bundled, hard);
    for (const tool of ["Edit", "Write"] as const) {
      assert.equal(f.floor(pathTarget(tool, hard))?.blocked, true, tool);
    }
  } finally {
    f.dispose();
  }
});

test("#11 realpathLenient / isCaseInsensitiveFs units", () => {
  const f = fixture();
  try {
    assert.equal(realpathLenient("/"), "/");
    const real = realpathSync(f.root);
    assert.equal(realpathLenient(join(f.root, "a", "b", "c")), join(real, "a", "b", "c"), "missing tail kept");
    assert.equal(realpathLenient("/definitely-missing-piperm/x"), "/definitely-missing-piperm/x");
    assert.equal(isCaseInsensitiveFs("/"), false, "no cased name to probe");
    assert.equal(isCaseInsensitiveFs(f.bundled), caseInsensitive(f.bundled), "agrees with a direct probe");
    // A case-swapped sibling that is a different file never reads as folding.
    const lower = join(f.root, "probe");
    mkdirSync(lower);
    let distinct = false;
    try {
      mkdirSync(join(f.root, "PROBE"));
      distinct = true;
    } catch {
      // EEXIST: the filesystem folds case.
    }
    assert.equal(isCaseInsensitiveFs(lower), !distinct);
  } finally {
    f.dispose();
  }
});
