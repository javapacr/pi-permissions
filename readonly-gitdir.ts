/**
 * Whether git reads only from the repository it seems to be in (#39). It prints
 * lines of its own files in messages, and a link, a redirect or borrowed
 * objects make those another repository's or another file's, which no check of
 * the command's words can see.
 */

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export type GitFolders = {
  /** The top of the work tree. */
  top: string;
  /** The folder git keeps this work tree's files in. */
  gitDir: string;
  /** The folder all work trees share, which holds the objects. */
  common: string;
};

const MAX_ENTRIES = 50_000;
const BORROWED_OBJECTS = ["alternates", "http-alternates"];

const real = (path: string): string => realpathSync.native(path);

const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Whether the folder is the work tree's own `.git`, or a linked work tree's folder that points back to it. */
function belongsToTop(top: string, gitDir: string, common: string): boolean {
  if (gitDir === common) return common === join(real(top), ".git");
  if (dirname(gitDir) !== join(common, "worktrees")) return false;
  const pointsTo = readFileSync(join(gitDir, "gitdir"), "utf8").replace(/\n$/, "");
  return real(resolve(gitDir, pointsTo)) === real(join(top, ".git"));
}

/** Hooks are left out: the hook check follows them. */
async function holdsOnlyFiles(common: string, maxEntries: number): Promise<boolean> {
  const worktrees = join(common, "worktrees");
  const pending = [common];
  let seen = 0;
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    for await (const entry of await opendir(folder)) {
      if (++seen > maxEntries) return false;
      if (entry.name === "hooks" && (folder === common || dirname(folder) === worktrees)) continue;
      // A pipe would hold git back while its config changes.
      if (!entry.isFile() && !entry.isDirectory()) return false;
      if (entry.isDirectory()) pending.push(join(folder, entry.name));
    }
  }
  return true;
}

export async function isSelfContained({ top, gitDir, common }: GitFolders, maxEntries = MAX_ENTRIES): Promise<boolean> {
  const dotGit = lstatSync(join(top, ".git"));
  if (!dotGit.isDirectory() && !dotGit.isFile()) return false;
  // Links above the repository are fine; the folders themselves must not be any.
  const unlinked = (path: string): boolean => real(path) === join(real(dirname(path)), basename(path));
  if (basename(common) !== ".git" || !unlinked(common) || !unlinked(gitDir)) return false;
  const realCommon = real(common);
  if (!belongsToTop(top, real(gitDir), realCommon)) return false;
  if (BORROWED_OBJECTS.some((name) => exists(join(realCommon, "objects", "info", name)))) return false;
  return holdsOnlyFiles(realCommon, maxEntries);
}
