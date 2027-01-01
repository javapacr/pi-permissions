/**
 * #18: grep and find walk hidden files below the folder they are given, so a
 * search above a protected path reaches into it. Both block when that path
 * exists; ls shows one level of names and stays free.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withHarness, type Harness } from "./harness.ts";

const SEARCH_TOOLS = ["grep", "find"];

function plantSecret(h: Harness) {
  mkdirSync(join(h.home, ".ssh"), { recursive: true });
  writeFileSync(join(h.home, ".ssh", "id_rsa"), "secret");
}

const assertBlocked = async (h: Harness, tool: string, path: string) => {
  const verdict = await h.toolCall(tool, { pattern: "x", path });
  assert.equal(verdict?.block, true, `must block: ${tool} ${path}`);
  assert.match(String(verdict?.reason), /safety floor: (grep|find) of .* contains protected path/);
};

const assertFree = async (h: Harness, tool: string, path?: string) =>
  assert.equal(await h.toolCall(tool, { pattern: "x", ...(path === undefined ? {} : { path }) }), undefined, `${tool} ${path}`);

test("#18 grep and find above an existing protected path block, in bypass mode and children too", async () => {
  for (const child of [false, true]) {
    await withHarness({ child }, async (h) => {
      plantSecret(h);
      for (const tool of SEARCH_TOOLS) {
        for (const path of ["~", h.home, `${h.home}/`, dirname(h.home), "/"]) await assertBlocked(h, tool, path);
      }
    });
  }
});

test("#18 ls above a protected path stays free; the protected folder itself still blocks", async () => {
  await withHarness({}, async (h) => {
    plantSecret(h);
    await assertFree(h, "ls", "~");
    for (const tool of [...SEARCH_TOOLS, "ls"]) {
      assert.match(String((await h.toolCall(tool, { pattern: "x", path: "~/.ssh" }))?.reason), /of protected path ~\/\.ssh/);
    }
  });
});

test("#18 grep and find stay free where no protected path exists below", async () => {
  await withHarness({}, async (h) => {
    for (const tool of SEARCH_TOOLS) await assertFree(h, tool, "~");
    plantSecret(h);
    mkdirSync(join(h.home, "src"));
    mkdirSync(join(h.home, ".ss"));
    for (const tool of SEARCH_TOOLS) {
      await assertFree(h, tool);
      await assertFree(h, tool, "~/src");
      await assertFree(h, tool, "~/.ss");
    }
  });
});

test("#18 no path means the cwd: blocks when the cwd holds a protected path", async () => {
  await withHarness({}, async (h) => {
    writeFileSync(join(h.cwd, "secrets.txt"), "secret");
    h.write(".pi/permissions.json", JSON.stringify({ protectedPaths: [join(h.cwd, "secrets.txt")] }));
    for (const tool of SEARCH_TOOLS) {
      assert.match(String((await h.toolCall(tool, { pattern: "x" }))?.reason), /contains protected path/);
    }
  });
});

test("#18 a search through a symlink to the ancestor, or above a symlinked entry's real place, blocks", async () => {
  await withHarness({}, async (h) => {
    plantSecret(h);
    symlinkSync(h.home, join(h.cwd, "it\u2019s"), "dir");
    for (const tool of SEARCH_TOOLS) {
      await assertBlocked(h, tool, "it\u2019s");
      await assertBlocked(h, tool, "it's"); // pi's curly-apostrophe fallback
    }
    const dotfiles = mkdtempSync(join(tmpdir(), "piperm-d-"));
    try {
      mkdirSync(join(dotfiles, "aws"));
      symlinkSync(join(dotfiles, "aws"), join(h.home, ".aws"), "dir");
      for (const tool of SEARCH_TOOLS) await assertBlocked(h, tool, dotfiles);
    } finally {
      rmSync(dotfiles, { recursive: true, force: true });
    }
  });
});

test("#18 a case-folded ancestor blocks exactly when the filesystem folds case", async () => {
  await withHarness({}, async (h) => {
    mkdirSync(join(h.home, ".kube"));
    writeFileSync(join(h.home, ".kube", "config"), "secret");
    const folded = join(h.home, ".KUBE");
    const insensitive = statSync(folded, { throwIfNoEntry: false }) !== undefined;
    for (const tool of SEARCH_TOOLS) {
      if (insensitive) await assertBlocked(h, tool, folded);
      else await assertFree(h, tool, folded);
    }
  });
});
