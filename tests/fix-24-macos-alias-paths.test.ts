/**
 * #24: macOS opens the same file through alias namespaces that realpath does
 * not undo. `/System/Volumes/Data/…` is rewritten to the normal path before the
 * floor compares; `/.vol`, `/.nofollow` and `/.resolve` block outright, since
 * their target cannot be read off the path.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMacAliasPath, realpathLenient, stripDataVolume } from "../safety.ts";
import { withHarness, type Harness } from "./harness.ts";

const DATA = "/System/Volumes/Data";
const PATH_TOOLS = ["read", "edit", "write", "grep", "find", "ls"];
const onMac = { skip: process.platform !== "darwin" && "macOS only" };

/** Plants `~/.ssh/id_rsa` and returns its real path. */
function plantSecret(h: Harness): string {
  mkdirSync(join(h.home, ".ssh"), { recursive: true });
  writeFileSync(join(h.home, ".ssh", "id_rsa"), "secret");
  return realpathSync.native(join(h.home, ".ssh", "id_rsa"));
}

const call = (h: Harness, tool: string, path: string) => h.toolCall(tool, { pattern: "x", path });

const assertBlocked = async (h: Harness, tool: string, path: string, reason = /safety floor/) => {
  const verdict = await call(h, tool, path);
  assert.equal(verdict?.block, true, `must block: ${tool} ${path}`);
  assert.match(String(verdict?.reason), reason, `${tool} ${path}`);
};

const SPELLINGS: Array<{ name: string; alias: (file: string) => string }> = [
  { name: "/System/Volumes/Data", alias: (file) => DATA + file },
  { name: "/System/Volumes/Data in another case", alias: (file) => "/system/volumes/DATA" + file },
  { name: "/.nofollow", alias: (file) => "/.nofollow" + file },
  { name: "/.resolve/N", alias: (file) => "/.resolve/1" + file },
  { name: "/.vol/dev/inode", alias: (file) => { const s = statSync(file); return `/.vol/${s.dev}/${s.ino}`; } },
  { name: "/.vol/dev/2/path", alias: (file) => `/.vol/${statSync(file).dev}/2${file}` },
  { name: "/.vol/dev/folder inode/name", alias: (file) => { const s = statSync(join(file, "..")); return `/.vol/${s.dev}/${s.ino}/id_rsa`; } },
  { name: "/.nofollow around /System/Volumes/Data", alias: (file) => "/.nofollow" + DATA + file },
];

for (const { name, alias } of SPELLINGS) {
  test(`#24 every path tool blocks a protected file spelled through ${name}`, onMac, async () => {
    for (const child of [false, true]) {
      await withHarness({ child }, async (h) => {
        const spelled = alias(plantSecret(h));
        assert.equal(readFileSync(spelled, "utf8"), "secret", "fixture: the alias opens the file");
        for (const tool of PATH_TOOLS) await assertBlocked(h, tool, spelled);
      });
    }
  });
}

test("#24 a new file under a protected folder blocks through every alias", async () => {
  await withHarness({}, async (h) => {
    const created = join(plantSecret(h), "..", "new_key");
    for (const prefix of [DATA, "/system/volumes/DATA", "/.nofollow", "/.resolve/1", "/.vol/1/2"]) {
      await assertBlocked(h, "write", prefix + created);
    }
  });
});

test("#24 a new file spelled with a letter APFS folds to the data volume's name blocks", onMac, async () => {
  await withHarness({}, async (h) => {
    const created = join(plantSecret(h), "..", "new_key");
    await assertBlocked(h, "write", `/\u017Fystem/Volumes/Data${created}`, /of protected path/);
  });
});

test("#24 a symlink into an alias path blocks, existing target or not", onMac, async () => {
  await withHarness({}, async (h) => {
    const file = plantSecret(h);
    const targets = { data: DATA + file, dataNew: `${DATA}${file}.new`, nofollow: "/.nofollow" + file, vol: "/.vol/1/2" + file };
    for (const [name, target] of Object.entries(targets)) {
      symlinkSync(target, join(h.cwd, name));
      for (const tool of ["read", "write"]) await assertBlocked(h, tool, name);
    }
  });
});

test("#24 grep and find block on every folder above a protected path, spelled through the data volume", onMac, async () => {
  await withHarness({}, async (h) => {
    const home = join(plantSecret(h), "..", "..");
    // The data volume is mounted inside /System/Volumes, so a search there walks into it.
    const above = [DATA + home, DATA, `${DATA}/private`, "/system/volumes/data", "/System/Volumes", "/System"];
    for (const tool of ["grep", "find"]) {
      for (const path of above) await assertBlocked(h, tool, path, /contains protected path/);
    }
    for (const path of above) assert.equal(await call(h, "ls", path), undefined, `ls ${path}`);
  });
});

test("#24 a protected entry spelled through the data volume guards the normal path", onMac, async () => {
  await withHarness({}, async (h) => {
    const file = join(realpathSync.native(h.cwd), "secrets.txt");
    writeFileSync(file, "secret");
    h.write(".pi/permissions.json", JSON.stringify({ protectedPaths: [DATA + file] }));
    for (const path of ["secrets.txt", file, DATA + file]) await assertBlocked(h, "read", path);
    await assertBlocked(h, "grep", ".", /contains protected path/);
  });
});

test("#24 /.vol, /.nofollow and /.resolve block for an unprotected file too, also through an absolute link", onMac, async () => {
  await withHarness({}, async (h) => {
    const cwd = realpathSync.native(h.cwd);
    writeFileSync(join(cwd, "notes.txt"), "hi");
    symlinkSync(join(cwd, "notes.txt"), join(cwd, "link"));
    const { dev, ino } = statSync(cwd);
    const viaInode = `/.vol/${dev}/${ino}/link`;
    assert.equal(readFileSync(viaInode, "utf8"), "hi", "fixture");
    for (const path of [viaInode, `/.nofollow${cwd}/notes.txt`, `/.resolve/1${cwd}/notes.txt`]) {
      for (const tool of PATH_TOOLS) await assertBlocked(h, tool, path, /macOS alias path/);
    }
  });
});

test("#24 a search above an entry only the data volume has blocks when the entry exists", onMac, async () => {
  await withHarness({}, async (h) => {
    h.write(".pi/permissions.json", JSON.stringify({ protectedPaths: [`${DATA}/definitely-missing-piperm`] }));
    for (const path of [DATA, "/System"]) assert.equal(await call(h, "grep", path), undefined, `absent entry: ${path}`);
  });
  await withHarness({}, async (h) => {
    const entry = `${DATA}/.fseventsd`; // on every volume, and not shown at `/`
    assert.ok(existsSync(entry) && !existsSync("/.fseventsd"), "fixture");
    h.write(".pi/permissions.json", JSON.stringify({ protectedPaths: [entry] }));
    for (const path of [DATA, "/System"]) await assertBlocked(h, "grep", path, /contains protected path/);
  });
});

test("#24 unprotected files through the data volume stay free, and so do lookalike names", async () => {
  await withHarness({}, async (h) => {
    plantSecret(h);
    writeFileSync(join(h.cwd, "notes.txt"), "hi");
    const cwd = realpathSync.native(h.cwd);
    for (const tool of ["read", "grep", "ls"]) assert.equal(await call(h, tool, `${DATA}${cwd}/notes.txt`), undefined, tool);
    for (const path of [".vol/x", ".nofollow", "/.volume/x", "/System/Volumes/Database/x"]) {
      assert.equal(await call(h, "read", path), undefined, path);
    }
  });
});

test("#24 stripDataVolume and isMacAliasPath units", () => {
  const strip: Array<[string, string]> = [
    [DATA, "/"],
    [`${DATA}/`, "/"],
    [`${DATA}/Users/me`, "/Users/me"],
    ["/system/VOLUMES/data/Users/Me", "/Users/Me"],
    ["/System/Volumes/Database", "/System/Volumes/Database"],
    [`/x${DATA}/y`, `/x${DATA}/y`],
    ["/Users/me", "/Users/me"],
    ["/", "/"],
  ];
  for (const [input, expected] of strip) assert.equal(stripDataVolume(input), expected, input);
  for (const p of ["/.vol", "/.vol/1/2", "/.nofollow/etc", "/.resolve/1/etc", "/.NoFollow/etc"]) assert.equal(isMacAliasPath(p), true, p);
  for (const p of ["/", "/.volume", "/x/.vol/1", ".vol/1", `${DATA}/etc`]) assert.equal(isMacAliasPath(p), false, p);
  assert.equal(realpathLenient(`${DATA}/definitely-missing-piperm/x`), "/definitely-missing-piperm/x");
});
