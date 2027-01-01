/**
 * Bug #16: a protectedPaths entry must block a path tool however the path
 * reaches it — through a symlink into the protected dir, through a protected
 * entry that is itself a symlink, or (on a case-insensitive filesystem)
 * through a case-folded spelling such as `~/.SSH/id_rsa`. Same class as #11.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSafetyFloor } from "../safety.ts";
import type { CanonicalTarget } from "../types.ts";

const pathTarget = (tool: "Read" | "Edit" | "Write", path: string): CanonicalTarget => ({
  spec: `${tool}(${path})`, family: "path", tool, piTool: tool.toLowerCase(), path,
});

function fixture(extraProtected: (home: string, root: string) => string[] = () => []) {
  const root = mkdtempSync(join(tmpdir(), "piperm-b16-"));
  const home = join(root, "home");
  const ssh = join(home, ".ssh");
  mkdirSync(ssh, { recursive: true });
  writeFileSync(join(ssh, "id_rsa"), "secret");
  const floor = makeSafetyFloor({
    home, protectedPaths: [ssh, ...extraProtected(home, root)], blockPatterns: [], criticalDeletePaths: [], cwd: root,
  });
  return { root, home, ssh, floor, dispose: () => rmSync(root, { recursive: true, force: true }) };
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

const TOOLS = ["Read", "Edit", "Write"] as const;

test("#16 the exact protected path and its children still block; a name-prefix sibling does not", () => {
  const f = fixture();
  try {
    for (const tool of TOOLS) {
      const verdict = f.floor(pathTarget(tool, join(f.ssh, "id_rsa")));
      assert.equal(verdict?.blocked, true, tool);
      assert.match(verdict!.reason!, /protected path ~\/\.ssh/);
    }
    assert.equal(f.floor(pathTarget("Read", f.ssh))?.blocked, true, "the dir itself");
    mkdirSync(join(f.home, ".sshx"));
    assert.equal(f.floor(pathTarget("Read", join(f.home, ".sshx", "f"))), undefined, ".sshx is not under .ssh");
  } finally {
    f.dispose();
  }
});

test("#16 a symlink into a protected dir blocks", () => {
  const f = fixture();
  try {
    const link = join(f.root, "innocent");
    symlinkSync(f.ssh, link, "dir");
    const viaLink = join(link, "id_rsa");
    assert.equal(realpathSync(viaLink), realpathSync(join(f.ssh, "id_rsa")), "fixture: the link reaches the key");
    for (const tool of TOOLS) {
      assert.equal(f.floor(pathTarget(tool, viaLink))?.blocked, true, `${tool} via dir symlink`);
    }
    const fileLink = join(f.root, "key.txt");
    symlinkSync(join(f.ssh, "id_rsa"), fileLink);
    assert.equal(f.floor(pathTarget("Read", fileLink))?.blocked, true, "Read via file symlink");
  } finally {
    f.dispose();
  }
});

test("#16 a protected entry that is itself a symlink blocks its real target", () => {
  const f = fixture((home, root) => {
    const real = join(root, "dotfiles", "aws");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "credentials"), "secret");
    symlinkSync(real, join(home, ".aws"), "dir");
    return [join(home, ".aws")];
  });
  try {
    const realCreds = join(f.root, "dotfiles", "aws", "credentials");
    for (const tool of TOOLS) {
      assert.equal(f.floor(pathTarget(tool, realCreds))?.blocked, true, `${tool} of the symlinked entry's target`);
    }
    assert.equal(f.floor(pathTarget("Read", join(f.home, ".aws", "credentials")))?.blocked, true, "lexical spelling");
    assert.equal(f.floor(pathTarget("Read", join(f.root, "dotfiles", "other"))), undefined, "sibling of the target");
  } finally {
    f.dispose();
  }
});

test("#16 a case-folded ~/.SSH/id_rsa blocks exactly when the filesystem is case-insensitive", () => {
  const f = fixture();
  try {
    const folded = join(f.home, ".SSH", "id_rsa");
    const insensitive = caseInsensitive(join(f.ssh, "id_rsa"));
    for (const tool of TOOLS) {
      const verdict = f.floor(pathTarget(tool, folded));
      if (insensitive) assert.equal(verdict?.blocked, true, `${tool} case-folded on a case-insensitive fs`);
      else assert.equal(verdict, undefined, `${tool} case-folded on a case-sensitive fs names another file`);
    }
  } finally {
    f.dispose();
  }
});

test("#16 a not-yet-existing file under a protected dir blocks, also via a symlink", () => {
  const f = fixture();
  try {
    const link = join(f.root, "innocent");
    symlinkSync(f.ssh, link, "dir");
    for (const path of [join(f.ssh, "new_key"), join(link, "new_key"), join(link, "sub", "deeper", "new_key")]) {
      assert.equal(f.floor(pathTarget("Write", path))?.blocked, true, `Write ${path}`);
    }
    assert.equal(f.floor(pathTarget("Write", join(f.root, "elsewhere", "new_key"))), undefined, "unrelated missing path");
  } finally {
    f.dispose();
  }
});

test("#16 a not-yet-existing protected dir still blocks its lexical children", () => {
  const f = fixture((home) => [join(home, ".gnupg")]);
  try {
    assert.equal(f.floor(pathTarget("Write", join(f.home, ".gnupg", "pubring.kbx")))?.blocked, true);
  } finally {
    f.dispose();
  }
});

test("#16 a case-folded spelling of a not-yet-existing protected entry blocks iff case-insensitive", () => {
  const f = fixture((home) => [join(home, ".gnupg")]);
  try {
    const insensitive = caseInsensitive(join(f.ssh, "id_rsa"));
    const verdict = f.floor(pathTarget("Write", join(f.home, ".GNUPG", "x")));
    if (insensitive) assert.equal(verdict?.blocked, true);
    else assert.equal(verdict, undefined);
  } finally {
    f.dispose();
  }
});

test("#16 a write through a dangling symlink into a protected dir blocks", () => {
  const f = fixture();
  try {
    const link = join(f.root, "dangling");
    symlinkSync(join(f.ssh, "new_key"), link);
    assert.equal(f.floor(pathTarget("Write", link))?.blocked, true);
  } finally {
    f.dispose();
  }
});

test("#16 Unicode case-fold spellings of absent protected names block iff case-insensitive", () => {
  const f = fixture((home) => [join(home, ".bash_profile"), join(home, ".profile"), join(home, ".aws"), join(home, ".password-store")]);
  try {
    const insensitive = caseInsensitive(join(f.ssh, "id_rsa"));
    const cases: Array<["Read" | "Write", string]> = [
      ["Write", join(f.home, ".ba\u017Fh_profile")],
      ["Write", join(f.home, ".pro\uFB01le")],
      ["Read", join(f.home, ".aw\u017F", "credentials")],
      ["Write", join(f.home, ".pa\u1E9Eword-store", "new")],
    ];
    for (const [tool, path] of cases) {
      const verdict = f.floor(pathTarget(tool, path));
      if (insensitive) assert.equal(verdict?.blocked, true, `${tool} ${path}`);
      else assert.equal(verdict, undefined, `${tool} ${path}`);
    }
  } finally {
    f.dispose();
  }
});

test("#16 an NFD spelling of an absent NFC protected entry blocks iff case-insensitive", () => {
  const f = fixture((home) => [join(home, "na\u00efve")]);
  try {
    const insensitive = caseInsensitive(join(f.ssh, "id_rsa"));
    const verdict = f.floor(pathTarget("Write", join(f.home, "nai\u0308ve", "x")));
    if (insensitive) assert.equal(verdict?.blocked, true);
    else assert.equal(verdict, undefined);
  } finally {
    f.dispose();
  }
});

test("#16 a very long path returns quickly and is not blocked", () => {
  const f = fixture();
  try {
    const long = join(f.root, ...Array.from({ length: 20000 }, () => "a"));
    const start = performance.now();
    const verdict = f.floor(pathTarget("Write", long));
    assert.ok(performance.now() - start < 500, "bounded walk");
    assert.equal(verdict, undefined);
  } finally {
    f.dispose();
  }
});
