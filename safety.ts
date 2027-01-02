/**
 * Always-on safety floor (FS3): catastrophic patterns, critical `rm -rf`,
 * protectedPaths — including READ gating (the never-gated-read hole the
 * backlog fixes). Runs inside the evaluator's checkSafety hook, before
 * deny/ask/allow rules and mode baselines, and cannot be overridden by
 * rules, modes, or dialog choices. Ported from zackify v1.0.6's index.ts
 * floor (see NOTICE), now operating on CanonicalTarget instead of raw tool
 * input so read/grep/find/ls are gated via their shared Read
 * canonicalization.
 */

import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import { normalizePiPath } from "./pi-paths.ts";
import {
  DYNAMIC,
  TooComplexError,
  absolutePath,
  commandIndex,
  commandName,
  globSegmentMatches,
  hasGlob,
  inFolder,
  mask,
  programIndex,
  readShell,
  unmask,
  type Cwds,
  type ShellWord,
  type SimpleCommand,
} from "./shell-words.ts";
import type { CanonicalTarget, FloorPattern } from "./types.ts";

export type Pattern = FloorPattern;

export type SafetyVerdict = {
  blocked: boolean;
  reason?: string;
};

/**
 * Pi-normalized (`@`, unicode spaces, `~`, `file://`; see pi-paths.ts) then
 * `resolve`d; relative paths resolve against the process cwd. Never throws:
 * this expands config entries (protectedPaths, criticalDeletePaths), and a
 * throw while building the floor would leave it uninstalled, so a malformed
 * `file://` entry falls back to a plain `resolve`.
 */
export function expandHome(p: string, home: string): string {
  try {
    return resolve(normalizePiPath(p, home));
  } catch {
    return resolve(p);
  }
}

export type SafetyFloorOptions = {
  home: string;
  /** Absolute, `~/`-expanded protected paths. Matched lexically and by
   * realpath (symlinks on either side), case-folded on case-insensitive filesystems (#16). */
  protectedPaths: string[];
  /** Always-blocking command substrings (config: `safety.blockPatterns`). */
  blockPatterns: Pattern[];
  /** Critical `rm -rf` targets, `~`-form or absolute (config: `safety.criticalDeletePaths`). */
  criticalDeletePaths: string[];
  /** Edit/Write of this file is blocked (the bundled defaults file, D17) — by
   * realpath, so symlinked and (on a case-insensitive filesystem) case-folded
   * spellings of it block too (#11). */
  selfProtectedFile?: string;
  /** Session cwd (rm -rf outside-project labeling + relative-target critical-dir detection). */
  cwd?: string;
};

/**
 * Static shell-variable expansion for floor reasoning (R2): $HOME, ${HOME},
 * $USER, ${USER} — the forms an unmodified model naturally emits. Command
 * substitution `$(…)` is deliberately NOT expanded (documented limitation,
 * parked: closing it requires shell-level evaluation).
 */
export function expandShellVars(command: string, home: string): string {
  const user = basename(home);
  return command
    .replace(/\$\{HOME\}/g, home)
    .replace(/\$HOME\b/g, home)
    .replace(/\$\{USER\}/g, user)
    .replace(/\$USER\b/g, user);
}

/** Long-flag normalization for rm (R2): `--recursive`/`--force` → short flags
 * so the short-flag rmRfPatterns also cover long-flag spellings. */
function normalizeRmLongFlags(command: string): string {
  return command.replace(/--recursive\b/g, "-r").replace(/--force\b/g, "-f");
}

/** Build the always-on floor as an evaluator checkSafety hook. */
export function makeSafetyFloor(
  opts: SafetyFloorOptions,
): (target: CanonicalTarget) => SafetyVerdict | undefined {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const selfProtected = opts.selfProtectedFile === undefined ? undefined : selfProtectedMatcher(opts.selfProtectedFile);
  /** Case-fold decision per real protected entry path (#16). */
  const foldCache = new Map<string, boolean>();
  return (target: CanonicalTarget): SafetyVerdict | undefined => {
    if (target.family === "bash") {
      // R2: reason about the variable-expanded command text so env-var
      // indirection ($HOME/.ssh/…) cannot slip past the floor.
      const command = expandShellVars(target.command ?? "", opts.home);

      const critical = checkCriticalRmRf(command, opts.home, cwd, opts.criticalDeletePaths);
      if (critical) return blocked(`critical rm -rf — ${critical}`);

      const catastrophe = findMatch(command, opts.blockPatterns);
      if (catastrophe) return blocked(`catastrophic command (${catastrophe.description})`);

      const protectedHit = findProtectedPathInText(command, opts.home, opts.protectedPaths);
      if (protectedHit) {
        return blocked(
          `bash command references protected path ${protectedHit.path} (matched ${JSON.stringify(protectedHit.matchedText)} at offset ${protectedHit.index} of evaluated command: ${contextSnippet(command, protectedHit.index, protectedHit.matchedText.length)})`,
        );
      }

      // The checks above see the raw text; this one sees the shell's words (#18).
      // PowerShell shares the family but not the shell's syntax.
      const respelled = target.tool === "Bash" ? checkShellWords(target.command ?? "", opts, cwd, foldCache) : undefined;
      return respelled === undefined ? undefined : blocked(respelled);
    }

    if (target.family === "path" && target.path !== undefined) {
      // #18: pi may open any of these spellings, so each one is checked.
      for (const targetPath of target.pathCandidates ?? [target.path]) {
        if (
          selfProtected !== undefined &&
          (target.tool === "Edit" || target.tool === "Write") &&
          selfProtected(targetPath)
        ) {
          return blocked(`${target.tool.toLowerCase()} of the bundled defaults file ${targetPath}`);
        }
        if (isTooDeepToResolve(targetPath)) {
          return blocked(
            `${target.tool.toLowerCase()} of ${readablePath(targetPath, opts.home)}, which leads to a path too long to check for protected files`,
          );
        }
        const realTarget = realpathLenient(targetPath);
        // #24: blocked whatever it names, because the path does not say which file that is.
        if (isMacAliasPath(targetPath) || isMacAliasPath(realTarget)) {
          return blocked(
            `${target.tool.toLowerCase()} through the macOS alias path ${readablePath(targetPath, opts.home)}, which can name any file — use its normal path`,
          );
        }
        const hit = opts.protectedPaths.find((p) => isUnderProtected(targetPath, realTarget, p, foldCache));
        if (hit) return blocked(`${target.tool.toLowerCase()} of protected path ${readablePath(hit, opts.home)}`);
        // #18: grep and find walk hidden files below their folder; ls shows one level of names and stays free.
        if (target.piTool !== "grep" && target.piTool !== "find") continue;
        const inside = opts.protectedPaths.find((p) => containsProtected(realTarget, p, foldCache));
        if (inside) {
          return blocked(
            `${target.piTool} of ${readablePath(targetPath, opts.home)}, which contains protected path ${readablePath(inside, opts.home)} — search a folder that does not contain it`,
          );
        }
      }
    }

    return undefined;
  };
}

/** macOS mounts the writable volume here and shows its folders at `/` too, so
 * every user file has a second path that realpath keeps as it is (#24). */
const DATA_VOLUME = "/System/Volumes/Data";

/** The normal path of an absolute path spelled through the macOS data volume:
 * `/System/Volumes/Data/Users/me` → `/Users/me`, in any spelling APFS folds to
 * that name (#24). Any other path is returned as it is. Apply it to a realpath:
 * a symlink can lead there. */
export function stripDataVolume(p: string): string {
  const segments = p.split("/");
  const onVolume = DATA_VOLUME.split("/").every((name, i) => segments[i] !== undefined && foldName(segments[i]) === foldName(name));
  return onVolume ? resolve("/", ...segments.slice(4)) : p;
}

/** Is this absolute, normalized path in a macOS namespace that opens files by
 * inode or by lookup flags (`/.vol`, `/.nofollow`, `/.resolve`)? realpath fails
 * on these or keeps the prefix, so callers must block them (#24). */
export function isMacAliasPath(p: string): boolean {
  return /^\/\.(?:vol|nofollow|resolve)(?:\/|$)/i.test(p);
}

/**
 * realpath of `p`, or — when `p` does not exist yet — the place a write to it
 * would land: the realpath of the nearest existing ancestor joined with the
 * remaining segments, after following dangling symlinks. A path on the macOS
 * data volume comes back as its normal path. Never throws.
 */
export function realpathLenient(p: string): string {
  const start = resolve(p);
  // The kernel rejects paths over PATH_MAX (ENAMETOOLONG), so nothing can land
  // there; skipping the walk bounds its cost on agent-supplied input.
  if (start.length > 4096) return stripDataVolume(start);
  try {
    return stripDataVolume(realpathSync.native(start));
  } catch {
    return stripDataVolume(realpathOfNearestAncestor(followLinks(start).path));
  }
}

/** Does `p` lead somewhere whose own path is over the kernel's limit? A short path
 * can, through links, and a link in there cannot be read to see where it goes.
 * `realpathLenient` can only guess for such a path, so callers must block it (#25). */
export function isTooDeepToResolve(p: string): boolean {
  const start = resolve(p);
  if (start.length > 4096 || realpathOrUndefined(start) !== undefined) return false;
  // Refused as given: nothing opens through it, so it is not a way in.
  if (readLink(start) === TOO_LONG) return false;
  return followLinks(start).tooDeep;
}

/** Resolves every symlink in the absolute path `p` the way the kernel does, one
 * segment at a time, so a link target and its `..` start from the link's real
 * folder (#25). Missing segments are kept. `tooDeep` when the way there passes a
 * path too long to look up; its segments are then kept as if they were no links. */
function followLinks(p: string): { path: string; tooDeep: boolean } {
  let current = parse(p).root;
  const pending = p.slice(current.length).split(sep).reverse();
  let hops = 0;
  let tooDeep = false;
  while (pending.length > 0) {
    const segment = pending.pop()!;
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      current = parentOf(current);
      continue;
    }
    const next = join(current, segment);
    const link = readLink(next);
    if (link === TOO_LONG) tooDeep = true;
    if (link === undefined || link === TOO_LONG || hops++ >= 40) {
      current = next;
      continue;
    }
    const root = parse(link).root;
    if (root !== "") current = root;
    pending.push(...link.slice(root.length).split(sep).reverse());
  }
  return { path: current, tooDeep };
}

/** The folder `..` leads to from `dir`. macOS shows some data-volume folders at
 * `/` too (`Users`, `usr/local`), and the kernel then goes up on that side; the
 * others (`usr`) stay on the volume. realpath gets this wrong: it cuts text. */
function parentOf(dir: string): string {
  const normal = stripDataVolume(dir);
  return dirname(normal !== dir && isSameFile(statOrUndefined(normal), statOrUndefined(dir)) ? normal : dir);
}

function realpathOrUndefined(p: string): string | undefined {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
}

function realpathOfNearestAncestor(p: string): string {
  const tail: string[] = [];
  for (let current = p; ; current = dirname(current)) {
    try {
      return join(realpathSync.native(current), ...tail);
    } catch {
      if (dirname(current) === current) return p;
      tail.unshift(basename(current));
    }
  }
}

const TOO_LONG = Symbol("path over the kernel's limit");

/** The target of the symlink `p`; undefined when it is not a symlink or is missing. */
function readLink(p: string): string | typeof TOO_LONG | undefined {
  try {
    return lstatSync(p).isSymbolicLink() ? readlinkSync(p) : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENAMETOOLONG" ? TOO_LONG : undefined;
  }
}

/**
 * Probe whether the filesystem holding `p` (its nearest existing ancestor)
 * folds case: stat a case-swapped spelling of the first ancestor whose name
 * has cased letters and check it names the same inode. Detected, never
 * assumed from the platform.
 */
export function isCaseInsensitiveFs(p: string): boolean {
  let current = realpathLenient(p);
  for (;;) {
    const name = basename(current);
    const swapped = [...name].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
    if (swapped !== name) {
      try {
        const original = statSync(current);
        try {
          const folded = statSync(join(dirname(current), swapped));
          return folded.ino === original.ino && folded.dev === original.dev;
        } catch {
          return false;
        }
      } catch {
        // `current` does not exist (not-yet-created tail): try its parent.
      }
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Case/normalization fold for protected-path comparison on case-insensitive
 * filesystems (#16). APFS folds with full Unicode case folding and ignores
 * NFC/NFD, so `.baſh_profile` (U+017F) and `.proﬁle` (U+FB01) name the same
 * file as `.bash_profile`/`.profile`, even when the name does not exist yet.
 * NFKD + case mapping over-folds; that only errs toward blocking. Lowering
 * first takes `ẞ` (U+1E9E) to `ß`, which then uppercases to `SS`.
 */
export const foldName = (p: string): string => p.normalize("NFKD").toLowerCase().toUpperCase().toLowerCase();

/** Is `target` the protected `entry` or beneath it (#16)? Lexical match, or
 * realpath match (`realTarget` is computed once per checked path). The entry is
 * resolved per call so re-pointed symlinks are honoured; only the fold decision
 * is memoized. */
function isUnderProtected(
  target: string,
  realTarget: string,
  entry: string,
  foldCache: Map<string, boolean>,
): boolean {
  if (target === entry || target.startsWith(entry + "/")) return true;
  const realEntry = realpathLenient(entry);
  return isWithin(realEntry, realTarget, foldsCase(realEntry, foldCache));
}

/** Does the folder `realTarget` hold the protected `entry` (#18)? Only an entry
 * that exists counts: an absent one has nothing to leak. Real paths suffice,
 * because grep and find do not follow symlinks below their folder. A search of
 * `/System` or `/System/Volumes` walks into the data volume mounted there (#24). */
function containsProtected(realTarget: string, entry: string, foldCache: Map<string, boolean>): boolean {
  const realEntry = realpathLenient(entry);
  const fold = foldsCase(realEntry, foldCache);
  if (isWithin(realTarget, realEntry, fold) && existsSync(entry)) return true;
  const onDataVolume = DATA_VOLUME + realEntry;
  return isWithin(realTarget, onDataVolume, fold) && existsSync(onDataVolume);
}

/** Is `child` equal to `parent` or beneath it, folded when the filesystem folds case? */
function isWithin(parent: string, child: string, fold: boolean): boolean {
  const p = fold ? foldName(parent) : parent;
  const c = fold ? foldName(child) : child;
  return c === p || c.startsWith(p.endsWith("/") ? p : p + "/");
}

function foldsCase(realEntry: string, foldCache: Map<string, boolean>): boolean {
  let fold = foldCache.get(realEntry);
  if (fold === undefined) {
    fold = isCaseInsensitiveFs(realEntry);
    foldCache.set(realEntry, fold);
  }
  return fold;
}

/** Matcher for "this path is the self-protected file" (#11): by realpath,
 * case-folded when the file's filesystem folds case, and by inode so a hard
 * link to it blocks too. */
function selfProtectedMatcher(file: string): (targetPath: string) => boolean {
  const fold = isCaseInsensitiveFs(file);
  const norm = (p: string) => (fold ? p.toLowerCase() : p);
  const lexical = resolve(file);
  const real = norm(realpathLenient(file));
  const inode = statOrUndefined(file);
  return (targetPath) => {
    if (resolve(targetPath) === lexical) return true;
    if (norm(realpathLenient(targetPath)) === real) return true;
    return isSameFile(inode, statOrUndefined(targetPath));
  };
}

type FileId = { ino: bigint; dev: bigint };

function isSameFile(a: FileId | undefined, b: FileId | undefined): boolean {
  return a !== undefined && b !== undefined && a.ino === b.ino && a.dev === b.dev;
}

function statOrUndefined(p: string): FileId | undefined {
  try {
    // Bigint: system folders have inodes past 2^53, where different ones round to the same number.
    return statSync(p, { bigint: true });
  } catch {
    return undefined;
  }
}

/** Thin standalone entry (the FS3 stub name); see makeSafetyFloor. */
export function checkSafety(
  target: CanonicalTarget,
  opts: SafetyFloorOptions,
): SafetyVerdict | undefined {
  return makeSafetyFloor(opts)(target);
}

function blocked(what: string): SafetyVerdict {
  return {
    blocked: true,
    reason: `Blocked by safety floor: ${what}. This cannot be overridden by rules or mode.`,
  };
}

/** Dialog labeling for bash commands: ⚠️ dangerous / 🚫 catastrophic. */
export function describeBashRisk(
  command: string,
  opts: { cwd?: string; home?: string; blockPatterns: Pattern[]; dangerLabels: Pattern[] },
): { icon: "🔒" | "⚠️" | "🚫"; note?: string } {
  const catastrophe = findMatch(command, opts.blockPatterns);
  if (catastrophe) return { icon: "🚫", note: `🚫 CATASTROPHIC: ${catastrophe.description}` };
  const danger = findMatch(command, opts.dangerLabels);
  if (danger) return { icon: "⚠️", note: `⚠️  DANGEROUS: ${danger.description}` };
  const rmDanger = checkDangerousRmRf(command, resolve(opts.cwd ?? process.cwd()), opts.home);
  if (rmDanger) return { icon: "⚠️", note: `⚠️  DANGEROUS: ${rmDanger.description}` };
  return { icon: "🔒" };
}

function readablePath(absolute: string, home: string): string {
  return home && (absolute === home || absolute.startsWith(`${home}/`)) ? absolute.replace(home, "~") : absolute;
}

/** zackify's command-text check: absolute OR `~`-form reference to a protected path.
 * Reports WHERE it matched (variant + offset) so block reasons are falsifiable
 * from the outside — a floor that cannot be overridden must not produce
 * unfalsifiable claims (P1 false-positive 2026-09-04). */
type ProtectedPathHit = {
  /** Readable (`~/`-collapsed) protected path for the reason prefix. */
  path: string;
  /** The exact variant found in the command text (absolute or ~ form). */
  matchedText: string;
  /** Offset of matchedText within the evaluated command. */
  index: number;
};

function findProtectedPathInText(
  command: string,
  home: string,
  protectedPaths: string[],
): ProtectedPathHit | undefined {
  for (const path of protectedPaths) {
    const tildeForm = path.replace(home, "~");
    const candidates = [
      { text: path, index: command.indexOf(path) },
      { text: tildeForm, index: tildeForm === path ? -1 : command.indexOf(tildeForm) },
    ].filter((candidate) => candidate.index !== -1).sort((a, b) => a.index - b.index);
    const hit = candidates[0];
    if (hit) return { path: readablePath(path, home), matchedText: hit.text, index: hit.index };
  }
  return undefined;
}

/** ~100-char single-line context window around the match, newline-collapsed,
 * ellipsized when truncated. */
function contextSnippet(text: string, index: number, length: number, window = 100): string {
  const start = Math.max(0, index - Math.floor(window / 2));
  const end = Math.min(text.length, index + length + Math.floor(window / 2));
  const body = text.slice(start, end).replace(/\s+/g, " ");
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

function findMatch(command: string, patterns: Pattern[]): Pattern | undefined {
  return patterns.find((pattern) => command.includes(pattern.pattern));
}

/** Critical `rm -rf` detection (zackify port; R2-hardened: long-flag variants,
 * path normalization (`//etc`, `/etc/../etc`), and cwd-relative targets). */
export function checkCriticalRmRf(
  command: string,
  home: string,
  cwd: string | undefined,
  criticalDeletePaths: string[],
): string | null {
  const critical = new Set(criticalDeletePaths.map((entry) => trimTrailingSlashes(expandHome(entry, home))));
  // R2: check both the raw text and the long-flag-normalized variant — the
  // short-flag patterns then cover `rm --recursive --force /etc` spellings.
  for (const variant of [command, normalizeRmLongFlags(command)]) {
    const hit = checkCriticalRmRfVariant(variant, home, cwd, critical);
    if (hit) return hit;
  }

  if (/\bsudo\s+/.test(command)) {
    const nested = checkCriticalRmRf(command.replace(/\bsudo\s+/, ""), home, cwd, criticalDeletePaths);
    if (nested) return `sudo ${nested}`;
  }

  return null;
}

function trimTrailingSlashes(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

function checkCriticalRmRfVariant(command: string, home: string, cwd: string | undefined, critical: Set<string>): string | null {
  for (const pattern of rmRfPatterns()) {
    const match = command.match(pattern);
    if (!match) continue;

    const targets = match[1]!.trim().split(/\s+/).filter((target) => !target.startsWith("-"));

    for (const target of targets) {
      const resolved = resolveAbsoluteShellTarget(target, home, cwd);
      if (!resolved) continue;

      const normalized = trimTrailingSlashes(resolved);
      if (critical.has(normalized)) return `rm -rf ${normalized} — recursive delete of a critical path`;
    }
  }

  return null;
}

/** Labeling-only: `rm -rf` targeting outside the project (dialog ⚠️). */
export function checkDangerousRmRf(
  command: string,
  cwd: string,
  home: string = homedir(),
): { description: string } | null {
  for (const pattern of rmRfPatterns()) {
    const match = command.match(pattern);
    if (!match) continue;

    const rawArgs = match[1]!.trim().split(/\s*(?:&&|\|\||[;|])\s*/)[0]!;
    const targets = rawArgs.split(/\s+/).filter((target) => !target.startsWith("-") && target.length > 0);
    const normalizedCwd = resolve(cwd);

    for (const target of targets) {
      const normalized = resolveShellTarget(target, cwd, home);
      if (normalized === normalizedCwd || normalized.startsWith(normalizedCwd + "/")) continue;
      return { description: `recursive force delete outside project (${target})` };
    }

    return null;
  }

  return null;
}

function rmRfPatterns() {
  return [
    /\brm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*)\s+(.*)/i,
    /\brm\s+-r\s+-f\s+(.*)/i,
    /\brm\s+-f\s+-r\s+(.*)/i,
  ];
}

function resolveAbsoluteShellTarget(target: string, home: string, cwd?: string): string | null {
  if (target === "~") return home;
  if (target.startsWith("~/")) return join(home, target.slice(2)); // join: `~//x` is ~/x, not /x
  if (target === "/*") return "/";
  // R2: resolve() normalizes `//etc` and `/etc/../etc` forms before the
  // critical-path comparison (raw-string compare missed both).
  if (target.startsWith("/")) return resolve(target);
  // R2: relative targets (rm -rf ../../../../..) resolve against the session
  // cwd when known, so deep-upward deletes that reach a critical dir are caught.
  if (cwd !== undefined) return resolve(cwd, target);
  return null;
}

function resolveShellTarget(target: string, cwd: string, home: string): string {
  if (target === "~") return home;
  if (target.startsWith("~/")) return join(home, target.slice(2)); // join: `~//x` is ~/x, not /x
  if (target.startsWith("/")) return resolve(target);
  return resolve(cwd, target);
}

/** macOS automount roots: each lookup beneath one asks the automounter (about
 * 20 ms, or a network wait), and any bash word may name one. */
const AUTOMOUNT = process.platform === "darwin" ? /^(?:\/System\/Volumes\/Data)?\/(?:home|net|Network)\//i : /(?!)/;

export type Realpath = {
  of(absolute: string): string;
  /** The real path of a directory entry, left on the data volume (see parentOf),
   * or undefined when it does not exist. */
  existing(absolute: string): string | undefined;
  /** A path looked up so far that leads past the kernel's limit (see isTooDeepToResolve). */
  tooDeep?: string;
};

/** {@link realpathLenient} for the many paths in one bash command: walks down
 * from the root, memoized, and stops at the first missing directory. Paths
 * beneath an automount root are compared as written. Like realpathLenient, it
 * returns data-volume paths as their normal path (#24). */
export function wordRealpath(): Realpath {
  type Found = { real: string; raw?: string; exists: boolean };
  const known = new Map<string, Found>();
  const lookup = (p: string, realParent: string): Found => {
    let found = known.get(p);
    if (found === undefined) {
      found = { real: join(realParent, basename(p)), exists: false };
      try {
        if (lstatSync(p, { throwIfNoEntry: false }) !== undefined) {
          const raw = realpathSync.native(p);
          found = { real: stripDataVolume(raw), raw, exists: true };
        }
      } catch (error) {
        found.real = realpathLenient(p); // unreadable, or a dangling symlink
        // Every folder above exists, so a shell that did `cd` there can still open a path the kernel refuses in full.
        const refused = (error as NodeJS.ErrnoException).code === "ENAMETOOLONG" && Buffer.byteLength(basename(p)) <= 255;
        if (refused || isTooDeepToResolve(p)) realpath.tooDeep = p;
      }
      known.set(p, found);
    }
    return found;
  };
  const walk = (p: string): Found => {
    if (AUTOMOUNT.test(p) || p.length > 4096) return { real: stripDataVolume(p), exists: false };
    let real = "/";
    for (let end = p.indexOf("/", 1); end > 0; end = p.indexOf("/", end + 1)) {
      const dir = lookup(p.slice(0, end), real);
      if (!dir.exists) return { real: join(dir.real, p.slice(end)), exists: false };
      real = dir.real;
    }
    return lookup(p, real);
  };
  const realpath: Realpath = {
    of: (p) => walk(p).real,
    existing: (p) => walk(p).raw,
  };
  return realpath;
}

/** `path` with each `..` applied to the real directory before it, as the kernel
 * does: `link/..` is the parent of what `link` points to. What follows the first
 * glob is kept as text. Undefined when it has no `..`, or when a directory on
 * the way is missing or unknown. */
function kernelPath(path: string, cwd: string | undefined, realpath: Realpath): string | undefined {
  if (!/(?:^|\/)\.\.(?:\/|$)/.test(path) || path.startsWith(DYNAMIC) || path.length > 4096) return undefined;
  const absolute = path.startsWith("/");
  if (!absolute && (cwd === undefined || hasGlob(cwd))) return undefined;
  const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
  const firstGlob = segments.findIndex((segment) => hasGlob(segment));
  const rest = segments.splice(firstGlob < 0 ? segments.length - 1 : firstGlob);
  let dir = absolute ? "/" : realpath.existing(unmask(cwd!));
  for (const segment of segments) {
    if (dir === undefined) return undefined; // the kernel fails here too
    dir = segment === ".." ? parentOf(dir) : realpath.existing(join(dir, unmask(segment)));
  }
  if (dir === undefined) return undefined;
  // Only the last segment can still be `..` here.
  return rest[0] === ".." ? mask(stripDataVolume(parentOf(dir))) : join(mask(stripDataVolume(dir)), ...rest);
}

/** Glob path `abs` with the directories before its first glob resolved. */
function realGlob(abs: string, realpath: Realpath): string | undefined {
  if (!hasGlob(abs)) return undefined;
  const segments = abs.split("/");
  const first = segments.findIndex((segment) => hasGlob(segment));
  const dir = unmask(segments.slice(0, first).join("/")) || "/";
  return join(mask(realpath.of(dir)), ...segments.slice(first));
}

/** Every absolute path (masked) that `path` may reach. */
export function candidates(path: string, cwd: string | undefined, realpath: Realpath): string[] {
  const abs = absolutePath(path, cwd);
  const found = [abs, abs && realGlob(abs, realpath), kernelPath(path, cwd, realpath)];
  // macOS's bash 3.2 lets `.*` match `..` too.
  const segments = path.split("/");
  for (let i = 0, changed = 0; i < segments.length - 1 && changed < 8; i++) {
    if (!hasGlob(segments[i]!) || !globSegmentMatches(segments[i]!, "..")) continue;
    segments[i] = "..";
    changed++;
    found.push(absolutePath(segments.join("/"), cwd));
  }
  return [...new Set(found.filter((p) => p !== undefined))];
}

/** A configured floor path in the forms a target can equal: as written, by
 * realpath and through the macOS data volume (which a glob can spell, #24),
 * case-folded when its filesystem folds case. */
type FloorEntry = { path: string; forms: string[]; names: string[][]; fold: boolean };

function floorEntry(path: string, foldCache: Map<string, boolean>, realpath: Realpath): FloorEntry {
  const real = realpath.of(path);
  const fold = AUTOMOUNT.test(real) || foldsCase(real, foldCache);
  const forms = [...new Set([path, real, join(DATA_VOLUME, real).replace(/\/$/, "")])];
  const folded = fold ? forms.map(foldName) : forms;
  return { path, forms: folded, names: folded.map((form) => form.split("/")), fold };
}

/** The floor's bash checks on the words the shell would see (#18): quoting,
 * globs, braces, `cd`, relative paths and nested shells are resolved by
 * shell-words.ts. Returns the block reason. */
function checkShellWords(
  command: string,
  opts: SafetyFloorOptions,
  cwd: string,
  foldCache: Map<string, boolean>,
): string | undefined {
  let commands: SimpleCommand[];
  try {
    commands = readShell(command, opts.home, cwd);
  } catch (err) {
    if (!(err instanceof TooComplexError)) throw err;
    const lists = [opts.protectedPaths, opts.blockPatterns, opts.criticalDeletePaths];
    if (lists.every((list) => list.length === 0)) return undefined; // nothing to check for
    return `bash command is too complex to check (${err.message})`;
  }

  const realpath = wordRealpath();
  const entryRealpath = wordRealpath(); // apart, so that only words set `tooDeep`
  let critical: FloorEntry[] | undefined;
  for (const cmd of commands) {
    for (const target of recursiveRmTargets(cmd)) {
      critical ??= opts.criticalDeletePaths.map((p) => floorEntry(trimTrailingSlashes(expandHome(p, opts.home)), foldCache, entryRealpath));
      for (const at of cmd.cwds) {
        const hit = criticalTarget(inFolder(target, at), at, critical, realpath);
        if (hit !== undefined) return `critical rm -rf — rm -rf ${hit} — recursive delete of a critical path${assumedFolder(", ", target, at, cmd.cwds, opts.home)}`;
      }
    }
    const text = cmd.words.map((w) => (w.redirect ? `${w.redirect[0]} ` : "") + unmask(w.text)).join(" ");
    const catastrophe = findMatch(text, opts.blockPatterns);
    if (catastrophe) return `catastrophic command (${catastrophe.description})`;
  }

  const entries = opts.protectedPaths.map((p) => floorEntry(p, foldCache, entryRealpath));
  const seen = new Set<string>();
  for (const cmd of commands) {
    const roles = wordRoles(cmd.words);
    for (const [i, { text }] of cmd.words.entries()) {
      const role = roles(i);
      for (const at of cmd.cwds) {
        const key = `${at ?? ""}\0${role}\0${text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const reason = wordReason(inFolder(text, at), role, at, entries, realpath, opts.home, assumedFolder(" ", text, at, cmd.cwds, opts.home));
        if (reason !== undefined) return reason;
      }
    }
  }
  return undefined;
}

/** Names the folder `at` a word was resolved in, where the command may run in several. */
function assumedFolder(before: string, word: string, at: string | undefined, cwds: Cwds, home: string): string {
  if (cwds.length < 2 || at === undefined || word.startsWith("/")) return "";
  return `${before}if the command runs in ${readablePath(unmask(at), home)}`;
}

/** Why `text` blocks when the command runs in `cwd`, if it does. */
function wordReason(
  text: string,
  role: WordRole,
  cwd: string | undefined,
  entries: FloorEntry[],
  realpath: Realpath,
  home: string,
  assumed: string,
): string | undefined {
  const hit = protectedWord(text, role, cwd, entries, realpath);
  const word = JSON.stringify(contextSnippet(unmask(text).replaceAll(DYNAMIC, "…"), 0, 100));
  if (hit === ALIAS) return `bash command uses a macOS alias path (word ${word}), which can name any file — use its normal path`;
  if (realpath.tooDeep !== undefined) {
    return `bash command uses ${readablePath(realpath.tooDeep, home)}, which leads to a path too long to check for protected files`;
  }
  return hit && `bash command references protected path ${readablePath(hit, home)} (word ${word} resolves to it${assumed})`;
}

/** How a command uses a word: a path it may open; `text`, where a relative path
 * is not one it opens; `listed`, where it reads names only; or `remote`, where
 * what follows a `:` is on another machine. */
type WordRole = "path" | "text" | "listed" | "remote";

export const PRINTS = new Set(["echo", "printf"]);
const LISTS = new Set(["ls", "eza", "du", "stat"]);
const COPIES = new Set(["scp", "rsync", "sftp"]);
const GREPS = new Set(["grep", "egrep", "fgrep", "rg"]);
/** Commands whose first operand is a pattern or program, with the short options
 * that give it instead. Letters before them that take a value end the cluster.
 * Not yq: it opens its first operand when that is a file. */
const FILTERS = new Map([
  ...["grep", "egrep", "fgrep"].map((name): [string, RegExp] => [name, /^-[^ABCDdefm-]*[ef]/]),
  ["rg", /^-[^ABCTefgmt-]*[ef]/],
  ["sed", /^-[^efi-]*[ef]/],
  ["awk", /^-[^EFefv-]*[Eef]/], // gawk: -E file
  ["jq", /^-[^f-]*f/],
]);
const PATTERN_OPTIONS = ["--regexp", "--expression", "--file", "--files", "--from-file", "--source"];
/** `-e` of grep, rg and sed, with the pattern in the next word. */
const PATTERN_NEXT = new Map([
  ...["grep", "egrep", "fgrep"].map((name): [string, RegExp] => [name, /^(?:-[^ABCDdefm-]*e|--regexp)$/]),
  ["rg", /^(?:-[^ABCTefgmt-]*e|--regexp)$/],
  ["sed", /^(?:-[^efi-]*e|--expression)$/],
]);
/** Options of grep and rg whose value in the next word is not the pattern. macOS
 * grep takes the value of `--context` only after `=`, so it is not listed. */
const GREP_VALUE_NEXT = /^(?:-[^ABCDdefm-]*[ABCDdm]|--(?:include|max-count|after-context|before-context))$/;
const RG_VALUE_NEXT = /^(?:-[^ABCTefgmt-]*[ABCTgmt]|--(?:glob|iglob|type|type-not|max-count|max-depth|context|after-context|before-context))$/;
/** Options whose value is a name to skip. `--exclude-from` and the like name a file to read. */
const SKIPS = /^--(?:exclude|exclude-dir|ignore-dir|ignore-glob|ignore-pattern)$/;
const SKIPS_WITH_VALUE = /^--(?:exclude|ignore)(?![\w-]*(?:from|file|path)=)[\w-]*=/;
const FIND_NAMES = /^-(?:i?name|i?path|i?wholename|i?regex)$/;
const GIT_MESSAGES = new Set(["commit", "tag", "merge", "stash", "notes"]);
const GH_MESSAGES = new Set(["pr", "issue", "release"]);
const MESSAGE = /^--(?:message|title|body|subject|notes)$/;

/** Options of other commands whose next word is a name to skip, and the flags
 * without a value that may come right before them. After any other option, the
 * skip option could itself be a value (`fd . -e -E .ssh`). */
const SHORT_SKIPS = new Map([
  ["fd", { skip: "-E", flags: /^(?:-[HIusiagLpl]+|--hidden|--no-ignore)$/ }],
  ["eza", { skip: "-I", flags: /^(?:-[1lGxRTFXaAdDfrhioHbBSgnmuUOZM@]+|--(?:tree|all|long|git|icons|group-directories-first))$/ }],
  ["tree", { skip: "-I", flags: /^-[adfiCDFghlprstu]+$/ }],
  ["zip", { skip: "-x", flags: /^-[rqyj0-9]+$/ }],
]);
/** `fd` options that run a command, which has options of its own. */
const FD_RUNS = /^-[^-]*[xX]|^--exec/;
const COMPARES = /^(?:=|==|!=)$/;

/** May the shell turn `text` into several words, or into an option? */
const unknownWords = (text: string): boolean => text.includes(DYNAMIC) || hasGlob(text);

/** Indexes of the words that `fd -E`, `eza -I`, `tree -I` and `zip -x` skip. */
function skippedNames(words: ShellWord[], start: number, name: string): number[] {
  const known = SHORT_SKIPS.get(name);
  if (known === undefined) return [];
  const args = [...words.keys()].slice(start + 1).filter((i) => words[i]!.redirect === undefined);
  const skipped: number[] = [];
  for (let k = 0; k < args.length; k++) {
    const text = words[args[k]!]!.text;
    if (text === "--" || (name === "fd" && FD_RUNS.test(text))) break;
    // More words, or a cluster such as `tree -LP`, whose values come later.
    if (unknownWords(text) || (/^-[^-]./.test(text) && !known.flags.test(text))) break;
    const before = k === 0 ? "" : words[args[k - 1]!]!.text;
    if (text !== known.skip || (before.startsWith("-") && !known.flags.test(before))) continue;
    // `zip -x` takes every name up to the next option or `@`.
    do {
      const value = words[args[k + 1] ?? -1]?.text ?? "-";
      if (/^[-@]/.test(value)) break;
      if (unknownWords(value)) return skipped;
      skipped.push(args[++k]!);
    } while (name === "zip");
  }
  return skipped;
}

/** The role of each word of a command. A floor block cannot be overridden, so
 * words that only name a path (`--exclude=.ssh`, `grep .profile f`) must not
 * count. A word is `text` only where the command is known not to open it. */
export function wordRoles(words: ShellWord[]): (i: number) => WordRole {
  const first = commandIndex(words);
  const at = programIndex(words);
  const command = at < 0 ? "" : commandName(words[at]!.text);
  const sub = command === "git" || command === "gh" ? subcommandIndex(words, at) : -1;
  const subcommand = words[sub]?.text ?? "";
  const gitGrep = command === "git" && subcommand === "grep";
  const name = gitGrep ? "grep" : command;
  const start = gitGrep ? sub : at;
  const git = command === "git" && GIT_MESSAGES.has(subcommand);
  const gh = command === "gh" && GH_MESSAGES.has(subcommand);

  const takesText = (option: string): boolean =>
    SKIPS.test(option) ||
    (name === "find" && FIND_NAMES.test(option)) ||
    PATTERN_NEXT.get(name)?.test(option) ||
    ((git || gh) && MESSAGE.test(option)) ||
    (git && /^-[A-Za-z]*m$/.test(option)) ||
    (gh && /^-[bt]$/.test(option));
  const texts = new Set([filterOperand(words, start, name), ...skippedNames(words, start, name)]);
  for (let i = start + 1; i < words.length; i++) {
    const { text } = words[i]!;
    if (text === "--") break; // only operands follow
    if (SKIPS_WITH_VALUE.test(text) || ((git || gh) && MESSAGE.test(text.split("=")[0]!)) || (git && /^-[A-Za-z]*m./.test(text))) texts.add(i);
    // The next word is this option's value, so it is not read as an option itself.
    if (takesText(text)) texts.add(++i);
  }

  return (i) => {
    const { text, redirect, regex } = words[i]!;
    if (regex) return "text";
    if (redirect !== undefined) return redirect === "<<<" ? "text" : "path";
    if (i >= first && i < at && text.includes("@")) return "path"; // `mise exec node@22 --`
    if (i >= first && i <= at) return text.includes("/") ? "path" : "text";
    if (texts.has(i) || PRINTS.has(name)) return "text";
    // A side of a comparison is a string, or a pattern in `[[`.
    const compares = name === "[[" || name === "[" || name === "test";
    if (compares && [words[i - 1], words[i + 1]].some((w) => w !== undefined && COMPARES.test(w.text))) return "text";
    if (name === "ssh" && !text.startsWith("-") && !/^-[A-Za-z]*[iFESo]$/.test(words[i - 1]?.text ?? "")) return "text";
    return LISTS.has(name) ? "listed" : COPIES.has(name) ? "remote" : "path";
  };
}

/** Index of the subcommand of `git` or `gh`, past global options (`git -C x commit`), or -1. */
function subcommandIndex(words: ShellWord[], at: number): number {
  for (let i = at + 1; i < words.length; i++) {
    const { text } = words[i]!;
    if (/^(?:-[CcR]|--git-dir|--work-tree|--namespace|--repo)$/.test(text)) i++;
    else if (!text.startsWith("-")) return i;
  }
  return -1;
}

/** Index of the operand that is a search pattern or program, or -1. */
function filterOperand(words: ShellWord[], at: number, name: string): number {
  const option = FILTERS.get(name);
  if (option === undefined) return -1;
  let operand = -1;
  for (let i = at + 1; i < words.length; i++) {
    const { text, redirect } = words[i]!;
    if (redirect !== undefined) continue;
    // After `--`, an option is an operand.
    if (text === "--") return operand >= 0 ? operand : words.findIndex((w, k) => k > i && w.redirect === undefined);
    const long = text.split("=")[0]!;
    if (option.test(text) || (long.length > 2 && PATTERN_OPTIONS.some((known) => known.startsWith(long)))) return -1;
    if (GREPS.has(name) && (name === "rg" ? RG_VALUE_NEXT : GREP_VALUE_NEXT).test(text)) i++;
    else if (operand < 0 && !text.startsWith("-")) operand = i;
  }
  return operand;
}

/** Targets of an `rm` that is recursive, or may be: an argument the shell
 * expands could hold `-r`. `-f` is not required, since without a terminal
 * `rm -r` does not prompt. Found behind any wrapper (`sudo`, `env`, `xargs`). */
function recursiveRmTargets(cmd: SimpleCommand): string[] {
  const first = cmd.words[programIndex(cmd.words)];
  const at = cmd.words.findIndex((w) => w.redirect === undefined && commandName(w.text) === "rm");
  if (at < 0 || first === undefined) return [];
  const name = commandName(first.text);
  if (GREPS.has(name) || PRINTS.has(name)) return []; // `rm` is text
  // `git rm` deletes tracked files only; `git submodule foreach rm` runs the real one.
  if (name === "git" && !cmd.words.slice(0, at).some((w) => w.text === "foreach" || w.text === "run")) return [];
  const targets: string[] = [];
  let recursive = false;
  let options = true;
  for (const { text, redirect } of cmd.words.slice(at + 1)) {
    if (redirect !== undefined) continue;
    if (options && text === "--") options = false;
    else if (options && text.startsWith("-")) {
      if (/^-[^-]*r/i.test(text) || text.includes(DYNAMIC) || (text.length > 2 && "--recursive".startsWith(text))) recursive = true;
    } else {
      if (options && text.startsWith(DYNAMIC)) recursive = true;
      targets.push(text);
    }
  }
  return recursive ? targets : [];
}

/** A last segment that names all or most of its directory (`*`, `.*`, `?*`, `.[!.]*`, `[a-z]*`). */
const WHOLE_DIR = /^\.{0,2}(?:\?+|\[(?:\[:\w+:\]|[^\]])+\])?\*+$/;
/** Emptying the temp dir is routine, so `/tmp/*` is not a delete of `/tmp`. */
const EMPTYABLE = new Set(["/tmp"]);

function criticalTarget(
  target: string,
  cwd: string | undefined,
  critical: FloorEntry[],
  realpath: Realpath,
): string | undefined {
  const followLink = /\/\.?$/.test(target); // `rm link/`
  for (const abs of candidates(target, cwd, realpath)) {
    const hit = criticalPath(abs, followLink, critical, realpath);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function criticalPath(abs: string, followLink: boolean, critical: FloorEntry[], realpath: Realpath): string | undefined {
  // `~/*`, and deeper: `~/*/*`, `~/**/*`.
  for (let dir = abs; WHOLE_DIR.test(basename(dir)); ) {
    dir = dirname(dir);
    const hit = hasGlob(dir)
      ? critical.find((e) => globHits(dir, e, "exact"))
      : findEntry([unmask(dir), realpath.of(unmask(dir))], critical);
    if (hit !== undefined && !EMPTYABLE.has(hit.path)) return `${trimTrailingSlashes(hit.path)} (contents)`;
  }
  if (hasGlob(abs)) return critical.find((e) => globHits(abs, e, "exact") || globHits(abs, e, "parent"))?.path;
  const plain = unmask(abs);
  // `rm link` removes the link itself; `rm link/` reaches what it points to.
  const real = followLink ? realpath.of(plain) : join(realpath.of(dirname(plain)), basename(plain));
  const hit = findEntry([plain, real], critical);
  if (hit !== undefined) return hit.path;
  // Deleting a parent (`~/..`) deletes the critical path in it.
  const parent = findEntry([plain, real], critical, (form, p) => form.startsWith(p + "/"));
  return parent && `${plain} (contains ${parent.path})`;
}

function findEntry(
  paths: string[],
  entries: FloorEntry[],
  matches = (form: string, path: string): boolean => form === path,
): FloorEntry | undefined {
  const folded = paths.map(foldName);
  return entries.find((e) => (e.fold ? folded : paths).some((p) => e.forms.some((form) => matches(form, p))));
}

/** The segments of the glob path looked at last, as written and case-folded: it is
 * compared with every entry. By segment, because folding can make a `/`. */
let lastGlob = { abs: "", raw: [""], folded: [""] };

function globSegments(abs: string): typeof lastGlob {
  if (lastGlob.abs !== abs) {
    const raw = abs.split("/");
    lastGlob = { abs, raw, folded: raw.map(foldName) };
  }
  return lastGlob;
}

/** Does glob path `abs` (masked) match the entry itself, a path `beneath` it
 * (or itself), or a `parent` folder of it? */
function globHits(abs: string, entry: FloorEntry, relation: "exact" | "beneath" | "parent"): boolean {
  const { raw, folded } = globSegments(abs);
  const pattern = entry.fold ? folded : raw;
  // Folding turns `[!A-Z]` into `[!a-z]`, so the pattern as written is tried too.
  const matches = (name: string, i: number): boolean =>
    hasGlob(pattern[i]!)
      ? globSegmentMatches(pattern[i]!, name) || globSegmentMatches(raw[i]!, name)
      : unmask(pattern[i]!) === name;
  return entry.names.some((names) => {
    if (relation === "parent") return pattern.length < names.length && pattern.every((_, i) => matches(names[i]!, i));
    return (relation === "exact" ? pattern.length === names.length : pattern.length >= names.length) && names.every(matches);
  });
}

/** Result of protectedWord for a word in a macOS alias namespace (isMacAliasPath). */
const ALIAS = Symbol("macOS alias path");
const ALIAS_NAMES = [".vol", ".nofollow", ".resolve"];

/** Is `abs` (masked), or what it resolves to, a path below `/.vol` and the like? */
function usesMacAlias(abs: string, realpath: Realpath): boolean {
  if (!hasGlob(abs)) return isMacAliasPath(unmask(abs)) || isMacAliasPath(realpath.of(unmask(abs)));
  const [, top, below] = abs.split("/");
  return below !== undefined && ALIAS_NAMES.some((name) => globSegmentMatches(top!.toLowerCase(), name) || globSegmentMatches(top!, name));
}

/** What splits an argument that may hold a path. */
export const PART_SEPARATOR = /[=:,;@<]/;

/** `word` and the parts of it a program may read as a path, without options. */
export function wordParts(word: string, separator: RegExp): string[] {
  const parts = new Set(word.split(separator));
  if (/^-[A-Za-z].*[./]/.test(word)) parts.add(word.slice(2));
  parts.add(word);
  return [...parts].filter((part) => !part.startsWith("-"));
}

/** The protected path `word` names or lies beneath, trying the whole word and
 * the parts a program may read as a path (`--file=P`, `-iP`, `@P`, `P:/mnt`). */
function protectedWord(
  word: string,
  role: WordRole,
  cwd: string | undefined,
  entries: FloorEntry[],
  realpath: Realpath,
): string | typeof ALIAS | undefined {
  const plainWord = unmask(word);
  const literal = entries.find((e) => plainWord.includes(e.path));
  if (literal) return literal.path;
  // A web address is not split: what follows its `=` or `:` is not a local path.
  const separator = /^https?:\/\//i.test(word) ? /(?!)/ : role === "remote" ? /[=,;@<]|:.*/s : PART_SEPARATOR;
  for (const part of wordParts(word, separator)) {
    if (role === "text" && !part.startsWith("/")) continue;
    for (const abs of candidates(part, cwd, realpath)) {
      if (role !== "text" && usesMacAlias(abs, realpath)) return ALIAS;
      if (hasGlob(abs)) {
        if (role === "listed") continue;
        const hit = entries.find((e) => globHits(abs, e, "beneath"));
        if (hit) return hit.path;
        continue;
      }
      const plain = unmask(abs);
      const hit = findEntry([plain, realpath.of(plain)], entries, (form, p) => p === form || p.startsWith(form + "/"));
      if (hit) return hit.path;
    }
  }
  return undefined;
}
