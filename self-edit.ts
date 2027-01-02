/**
 * Self-edits (#40): calls with which the agent could change its own permissions.
 * The evaluator asks for them before any ask or allow rule, in every mode.
 *
 * - Edit and Write: a pi permission file, or an agent file when the edit
 *   changes the mode some agent name resolves to. The edit is applied in memory
 *   and looked up the way a spawn looks agents up, before and after.
 * - Bash: a word that names a permission file or anything in an agent folder.
 *   What the command does with it is not known, so reading asks too.
 */

import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { basename, dirname, join } from "node:path";
import { definitionNames, FILES_ON_DISK, lookUpMode, parseFrontmatter, PRUNED_DIRS, resolveChildMode, type AgentFiles, type ResolveModeInput } from "./child.ts";
import { agentDirs, earlierPin, lookUpPin, pinNames } from "./earlier-pins.ts";
import { defaultLoaderPaths } from "./loader.ts";
import { SHIFT_TAB_ORDER } from "./modes.ts";
import { candidates, foldName, isCaseInsensitiveFs, PART_SEPARATOR, PRINTS, realpathLenient, wordParts, wordRealpath, wordRoles, type Realpath } from "./safety.ts";
import { commandName, DYNAMIC, globSegmentMatches, hasGlob, inFolder, mask, programIndex, readShell, unmask, type SimpleCommand } from "./shell-words.ts";
import type { CanonicalTarget } from "./types.ts";

/** How this session looks agents up; `cwd` is the session's folder. */
export type SelfEditEnv = ResolveModeInput & { home: string; agentDir: string };

const PERMISSION_FILES = ["permissions.json", "permissions.local.json"];
const AGENT_FOLDER = "agents";
/** Commands that keep the name of what they put in a folder: `cp x/permissions.json .pi`. */
const PLACES = new Set(["cp", "mv", "ln", "install", "rsync", "ditto"]);
/** Each name costs a few lookups; no real agent file has this many. */
const MAX_NAMES = 100;

/** Why this call may change the agent's own permissions; undefined when it does not. */
export function selfEditReason(target: CanonicalTarget, input: Record<string, unknown> | undefined, env: () => SelfEditEnv): string | undefined {
  const isBash = target.family === "bash";
  if (!isBash && target.tool !== "Edit" && target.tool !== "Write") return undefined;
  try {
    return isBash ? bashReason(target, env()) : fileReason(target, input ?? {}, env());
  } catch (error) {
    return `It could not be checked for changes to permission files (${error instanceof Error ? error.message : String(error)})`;
  }
}

// ---------------------------------------------------------------- paths

/** A path by segment, as written (masked, see shell-words.ts) and case-folded. */
type Path = { raw: string[]; names: string[] };

/** An unknown value ends its segment, since it may end in a `/`: `${DIR}permissions.json`. */
function readPath(masked: string): Path {
  const raw = masked.replaceAll(DYNAMIC, `${DYNAMIC}/`).split("/").filter(Boolean);
  return { raw, names: raw.map((segment) => foldName(unmask(segment))) };
}

const namesOf = (path: string): string[] => readPath(mask(path)).names;

function segmentIs({ raw, names }: Path, i: number, name: string): boolean {
  const segment = raw[i];
  if (segment === undefined) return false;
  return names[i] === name || (hasGlob(segment) && (globSegmentMatches(segment, name) || globSegmentMatches(foldName(segment), name)));
}

const isUnknown = (path: Path, i: number): boolean => path.raw[i]!.includes(DYNAMIC);

const isPath = (path: Path, names: string[]): boolean => path.raw.length === names.length && names.every((name, i) => segmentIs(path, i, name));

/** Where an agent file can be: a folder, or the target of a link in one. */
type AgentPlace = {
  names: string[];
  /** The folder whose sessions find it: the project's, or the home folder. */
  start: string;
  /** A `.agents` folder, where `skills` holds no agents. */
  hasSkills?: boolean;
  /** The name of the link to a linked file. */
  linkName?: string;
};

type Guarded = { permissionFiles: string[][]; folders: AgentPlace[]; linkedFiles: AgentPlace[] };

function guardedPaths(env: SelfEditEnv, realpath: Realpath): Guarded {
  const { piUser, piProject, piLocal } = defaultLoaderPaths(env.cwd);
  const spellings = (path: string) => [...new Set([path, join(realpath.of(dirname(path)), basename(path)), realpath.of(path)])];
  const guarded: Guarded = { permissionFiles: [piUser, piProject, piLocal].flatMap(spellings).map(namesOf), folders: [], linkedFiles: [] };
  const dirs = new Set([
    ...agentDirs(env),
    join(env.agentDir, AGENT_FOLDER),
    join(env.agentDir, "npm", "node_modules", "pi-subagents", AGENT_FOLDER),
    ...(env.builtinAgentsDir ? [env.builtinAgentsDir] : []),
  ]);
  for (const dir of dirs) {
    const hasSkills = basename(dir) === ".agents";
    const start = hasSkills ? dirname(dir) : dir.endsWith("/.pi/agents") ? dirname(dirname(dir)) : env.home;
    for (const path of spellings(dir)) guarded.folders.push({ names: namesOf(path), start, hasSkills });
    addLinked(guarded, { dir, start, hasSkills }, realpath, new Set());
  }
  return guarded;
}

/** Add what the links in an agent folder lead to. */
function addLinked(guarded: Guarded, { dir, start, hasSkills }: { dir: string; start: string; hasSkills: boolean }, realpath: Realpath, seen: Set<string>): void {
  const real = realpath.of(dir);
  if (seen.has(real) || !FILES_ON_DISK.isDirectory(dir)) return;
  seen.add(real);
  for (const entry of entriesOf(dir)) {
    if (entry.isFile() || PRUNED_DIRS.includes(entry.name) || (hasSkills && foldName(entry.name) === "skills")) continue;
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const place = { names: namesOf(realpath.of(path)), start };
      if (FILES_ON_DISK.isDirectory(path)) guarded.folders.push(place);
      else if (isMarkdown(path)) guarded.linkedFiles.push({ ...place, linkName: entry.name });
    }
    addLinked(guarded, { dir: path, start, hasSkills: false }, realpath, seen);
  }
}

function entriesOf(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return []; // unreadable: no agent is found in it either
  }
}

const isMarkdown = (path: string): boolean => /\.md$/i.test(path);

function isPermissionFile(path: Path, { permissionFiles }: Guarded): boolean {
  const last = path.raw.length - 1;
  return (PERMISSION_FILES.some((name) => segmentIs(path, last, name)) && path.raw.some((_, i) => i < last && (segmentIs(path, i, ".pi") || isUnknown(path, i))))
    || permissionFiles.some((names) => isPath(path, names));
}

/** Folders with a `.pi/agents` or `.agents` that holds `path`, or is it. */
function projectsOf(path: Path): string[] {
  return path.raw.flatMap((_, i) => {
    const isAgents = (segmentIs(path, i, ".pi") && segmentIs(path, i + 1, AGENT_FOLDER)) || (segmentIs(path, i, ".agents") && path.names[i + 1] !== "skills");
    return isAgents ? [`/${path.raw.slice(0, i).map(unmask).join("/")}`] : [];
  });
}

/** Is `path` this folder, or in it? An unknown value may stand for any folders above. */
function isInFolder(path: Path, { names, hasSkills }: AgentPlace): boolean {
  const reaches = (from: number, at: number): boolean =>
    names.slice(from).every((name, i) => segmentIs(path, at + i, name)) && !(hasSkills && path.names[at + names.length - from] === "skills");
  if (reaches(0, 0)) return true;
  const unknown = path.raw.findIndex((_, i) => isUnknown(path, i));
  if (unknown < 0 || !names.slice(0, unknown).every((name, i) => segmentIs(path, i, name))) return false;
  return path.raw.some((_, i) => isUnknown(path, i) && names.some((_, from) => from >= unknown && reaches(from, i + 1)));
}

const isAgentPath = (path: Path, { folders, linkedFiles }: Guarded): boolean =>
  projectsOf(path).length > 0 || folders.some((folder) => isInFolder(path, folder)) || linkedFiles.some(({ names }) => isPath(path, names));

// ---------------------------------------------------------------- bash

function bashReason(target: CanonicalTarget, env: SelfEditEnv): string | undefined {
  const commands = target.tool === "PowerShell" ? readPowerShell(target.command ?? "", env) : readShell(target.command ?? "", env.home, env.cwd);
  const realpath = wordRealpath();
  const guarded = guardedPaths(env, realpath);
  const seen = new Set<string>();
  for (const command of commands) {
    for (const masked of namedPaths(command, realpath, seen)) {
      const path = readPath(masked);
      const kind = isPermissionFile(path, guarded) ? "permission file" : isAgentPath(path, guarded) ? "agent file or folder" : undefined;
      if (kind) return `It names the ${kind} ${unmask(masked).replaceAll(DYNAMIC, "…")}; to look at it, use the read tool`;
    }
  }
  return undefined;
}

/** PowerShell quotes in other ways, so its text is also read as plain tokens. */
function readPowerShell(command: string, { home, cwd }: SelfEditEnv): SimpleCommand[] {
  const text = command.replaceAll("\\", "/");
  const tokens = text.split(/[\s'"`(){},;|&<>]+/).filter(Boolean);
  return [...readShell(text, home, cwd), { words: tokens.map((token) => ({ text: mask(token) })), cwds: [mask(cwd)] }];
}

/** Every path (masked) that the words of a command may name; those in `seen` were given before. */
function* namedPaths({ words, cwds }: SimpleCommand, realpath: Realpath, seen: Set<string>): Generator<string> {
  const program = programIndex(words);
  const roles = wordRoles(words);
  const isPrinting = program >= 0 && PRINTS.has(commandName(words[program]!.text));
  const placed = words.some(({ text }) => PLACES.has(commandName(text)))
    ? [...PERMISSION_FILES, AGENT_FOLDER].filter((name) => words.some(({ text }) => segmentIs(readPath(text), readPath(text).raw.length - 1, name)))
    : [];
  for (const [i, { text, redirect }] of words.entries()) {
    const isCommandName = redirect === undefined && i <= program && !text.includes("/");
    // A search pattern or message names no file. What `echo` or a here-string passes on may: `echo P | xargs rm`.
    const mayNameFile = !/\s/.test(text) && (text.startsWith("/") || redirect === "<<<" || isPrinting);
    if (isCommandName || (roles(i) === "text" && !mayNameFile) || /^https?:\/\//i.test(text)) continue;
    for (const cwd of cwds) {
      const key = `${cwd ?? ""}\0${placed.join()}\0${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const part of wordParts(inFolder(text, cwd), PART_SEPARATOR)) {
        for (const path of pathsOf(part, cwd, realpath)) {
          yield path;
          for (const name of placed) yield `${path}/${name}`;
        }
      }
    }
  }
}

/** The paths `part` may reach from `cwd`, links followed. One that starts with an unknown value keeps it. */
function pathsOf(part: string, cwd: string | undefined, realpath: Realpath): string[] {
  const isRelative = !part.startsWith("/");
  if (part !== "" && isRelative && (cwd === undefined || part.startsWith(DYNAMIC))) {
    return [withoutDots(part.startsWith(DYNAMIC) ? part : `${DYNAMIC}/${part}`)];
  }
  const found = candidates(part, cwd, realpath);
  return [...new Set(found.flatMap((path) => (hasGlob(path) ? [path] : [path, mask(realpath.of(unmask(path)))])))];
}

/** Resolves `.` and `..` after an unknown value, which a `..` cannot take back. */
function withoutDots(path: string): string {
  const kept: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") kept.push(segment);
    else if (!kept.at(-1)!.includes(DYNAMIC)) kept.pop();
  }
  return kept.join("/");
}

// ---------------------------------------------------------------- edit and write

function fileReason(target: CanonicalTarget, input: Record<string, unknown>, env: SelfEditEnv): string | undefined {
  const guarded = guardedPaths(env, wordRealpath());
  const paths = target.pathCandidates ?? [target.path!];
  for (const path of paths) {
    if ([path, realpathLenient(path)].some((each) => isPermissionFile(readPath(mask(each)), guarded))) return `It changes the permission file ${path}`;
  }
  // pi edits the first spelling that exists; where none does, it may by the time the edit runs.
  const existing = target.tool === "Edit" ? paths.filter((path) => existsSync(path)) : [];
  for (const path of existing.length > 0 ? existing : paths) {
    const reason = agentFileReason(path, target, input, env, guarded);
    if (reason) return reason;
  }
  return undefined;
}

function agentFileReason(path: string, target: CanonicalTarget, input: Record<string, unknown>, env: SelfEditEnv, guarded: Guarded): string | undefined {
  const real = realpathLenient(path);
  const spellings = [path, real].filter(isMarkdown).map((each) => readPath(mask(each)));
  const places = [
    ...guarded.folders.filter((folder) => spellings.some((each) => isInFolder(each, folder))),
    ...guarded.linkedFiles.filter(({ names }) => isPath(readPath(mask(real)), names)),
  ];
  const starts = [...spellings.flatMap(projectsOf), ...places.map(({ start }) => start)];
  if (starts.length === 0) return undefined;

  const before = existsSync(real) ? readFileSync(real, "utf8") : undefined;
  const after = target.tool === "Write" ? input.content : before === undefined ? undefined : applyEdits(before, editsOf(input));
  if (typeof after !== "string") return `It edits the agent file ${path} in a way that could not be checked, so it may change a permission mode`;

  const fileNames = [path, real, ...places.flatMap(({ linkName }) => linkName ?? [])];
  const names = new Set([before ?? "", after].map(parseFrontmatter).flatMap((fields) =>
    [...fileNames.flatMap((file) => pinNames(file, fields)), definitionNames(fields)?.full].filter((name): name is string => Boolean(name))));
  if (names.size > MAX_NAMES) return `It edits the agent file ${path}, which has too many names to check for a changed permission mode`;
  return modeChange({ path: real, content: after }, names, new Set([...starts, env.cwd]), env);
}

type Edit = { oldText: string; newText: string };

const isEdit = (value: unknown): value is Edit => {
  const edit = value as Partial<Edit> | null | undefined;
  return typeof edit?.oldText === "string" && typeof edit.newText === "string";
};

/** The edits in any input form pi takes (`prepareEditArguments` in its edit tool); undefined when one is invalid. */
function editsOf(input: Record<string, unknown>): Edit[] | undefined {
  let edits = input.edits;
  if (typeof edits === "string") {
    try {
      edits = JSON.parse(edits);
    } catch {
      edits = undefined;
    }
  }
  const all: unknown[] = Array.isArray(edits) ? [...edits] : isEdit(edits) ? [edits] : [];
  if (isEdit(input)) all.push(input);
  return all.length > 0 && all.every(isEdit) ? all : undefined;
}

/**
 * `content` after the edits, with LF line ends; each is matched against the
 * original, as pi does. Undefined unless each `oldText` is found exactly once:
 * pi also matches loosely, which is not repeated here.
 */
function applyEdits(content: string, edits: Edit[] | undefined): string | undefined {
  const toLf = (text: string) => text.replace(/\r\n?/g, "\n");
  if (edits === undefined || /\r(?!\n)/.test(content)) return undefined;
  const text = toLf(content);
  const changes = edits.map(({ oldText, newText }) => {
    const old = toLf(oldText);
    const start = text.indexOf(old);
    return { start, end: start + old.length, newText: toLf(newText), isUnique: old !== "" && start >= 0 && text.indexOf(old, start + 1) < 0 };
  }).sort((a, b) => a.start - b.start);
  if (changes.some(({ isUnique, start }, i) => !isUnique || start < (changes[i - 1]?.end ?? 0))) return undefined;
  const kept = changes.map(({ start, newText }, i) => text.slice(changes[i - 1]?.end ?? 0, start) + newText);
  return kept.join("") + text.slice(changes.at(-1)!.end);
}

type EditedFile = { path: string; content: string };

/** What the edit does to the mode of one of these agents, looked up from each of the folders `starts`. */
function modeChange(edited: EditedFile, names: Set<string>, starts: Set<string>, env: SelfEditEnv): string | undefined {
  const before = { files: FILES_ON_DISK, lookups: new Map() };
  // The earlier lookup takes the first match in the order the folder lists its files, which a new file's place decides.
  const afters = (["unshift", "push"] as const).map((add) => ({ files: withEdit(edited, add), lookups: new Map() }));
  // A config entry can hide a change here and not in another project, or once it is removed.
  const configs = [env, { ...env, children: undefined, userChildren: undefined, policyModes: undefined }];
  for (const cwd of starts) {
    for (const agentName of names) {
      for (const config of configs) {
        const from = modesOf({ ...config, ...before, cwd, agentName });
        for (const after of afters) {
          const to = modesOf({ ...config, ...after, cwd, agentName });
          const changed = from.findIndex((mode, i) => mode !== to[i]);
          if (changed >= 0) return `It changes the permission mode of agent ${agentName} (${from[changed] ?? "none"} → ${to[changed] ?? "none"})`;
        }
      }
    }
  }
  return undefined;
}

/**
 * The mode of an agent in each session mode, as its parent and as the child itself looks it up, and its earlier pin.
 * Also without the limit that the user's own settings put on a project: those can change later.
 */
function modesOf(input: ResolveModeInput) {
  const inputs = [false, true].flatMap((fullNameOnly) => SHIFT_TAB_ORDER.map((inherited) => ({ ...input, fullNameOnly, inherited })));
  return [...inputs.map((each) => resolveChildMode(each)), earlierPin(input), ...inputs.map((each) => lookUpMode(each)), lookUpPin(input)];
}

/** The files as the edit would leave them, with the folders it would make. */
function withEdit({ path, content }: EditedFile, add: "unshift" | "push"): AgentFiles {
  const segments = path.split("/");
  const realpath = wordRealpath();
  const fold = isCaseInsensitiveFs(path) ? foldName : (name: string) => name;
  const isSame = (a: string, b: string) => fold(a) === fold(b);
  /** The entry of `dir` that is, or leads to, the edited file. */
  const entryIn = (dir: string): string | undefined => {
    const above = realpath.of(dir).replace(/\/$/, "").split("/");
    return above.length < segments.length && above.every((name, i) => isSame(name, segments[i]!)) ? segments[above.length] : undefined;
  };
  return {
    isDirectory: (dir) => FILES_ON_DISK.isDirectory(dir) || entryIn(dir) !== undefined,
    list: (dir) => {
      const entry = entryIn(dir);
      const entries = entry === undefined || FILES_ON_DISK.isDirectory(dir) ? FILES_ON_DISK.list(dir) : [];
      if (entry !== undefined && !entries.some((each) => isSame(each, entry))) entries[add](entry);
      return entries;
    },
    read: (file) => (isSame(realpath.of(file), path) ? content : FILES_ON_DISK.read(file)),
  };
}
