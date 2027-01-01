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

      return undefined;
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
const foldName = (p: string): string => p.normalize("NFKD").toLowerCase().toUpperCase().toLowerCase();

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
  return home && absolute.startsWith(home) ? absolute.replace(home, "~") : absolute;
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
  if (target.startsWith("~/")) return resolve(home, target.slice(2));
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
  if (target.startsWith("~/")) return resolve(home, target.slice(2));
  if (target.startsWith("/")) return resolve(target);
  return resolve(cwd, target);
}
