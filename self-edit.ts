/**
 * Self-edits (#40): calls with which the agent could change its own permissions.
 * The evaluator asks for them before any ask or allow rule, in every mode.
 *
 * - Edit and Write: a pi permission file, a file that hides the agents beside
 *   it, or an agent file when the edit changes the mode some agent name resolves
 *   to. The edit is applied in memory and looked up the way a spawn looks agents
 *   up, before and after.
 * - Bash: a word that names a permission file or anything in an agent folder, or
 *   two words that name the file and its folder. What the command does with it is
 *   not known, so reading asks too.
 */

import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { basename, dirname, join } from "node:path";
import { definitionNames, FILES_ON_DISK, isNestedProject, lookUpMode, NESTED_MARKERS, parseFrontmatter, PRUNED_DIRS, resolveChildMode, type AgentFiles, type ResolveModeInput } from "./child.ts";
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
/** Commands that keep the name of what they put in a folder: `cp -r x/agents .pi`. */
const PLACES = new Set(["cp", "mv", "ln", "install", "rsync", "ditto", "scp", "sftp", "gcp", "copy-item", "cpi", "copy", "move-item", "mi", "move"]);
/** Commands that put what a web address names in the folder they run in. */
const DOWNLOADS = new Set(["curl", "wget"]);
const WEB_ADDRESS = /^https?:\/\//i;
/** Each name costs a few lookups; no real agent file has this many. */
const MAX_NAMES = 100;
/** Per agent folder; each costs a few lookups on every call. */
const MAX_FOLDERS = 1000;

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

/**
 * An unknown value ends its segment, since it may end in a `/`: `${DIR}permissions.json`.
 * In an unknown folder, a glob that spells no part of a name (`"$DIR"/*.json`)
 * is unknown too, until `.pi` or `.agents` is written out.
 */
function readPath(masked: string): Path {
  let isInUnknown = false;
  let isWritten = false; // `.pi` or `.agents` was
  const raw = masked.replaceAll(DYNAMIC, `${DYNAMIC}/`).split("/").filter(Boolean).map((segment) => {
    if (segment.includes(DYNAMIC)) isInUnknown = !isWritten;
    else if (isInUnknown && hasGlob(segment) && !spellsName(segment)) return DYNAMIC;
    else if ([".pi", ".agents"].some((name) => segmentMatches(segment, name))) {
      isWritten = true;
      isInUnknown = false;
    }
    return segment;
  });
  return { raw, names: raw.map((segment) => foldName(unmask(segment))) };
}

/** Is there a letter before the extension? */
const spellsName = (glob: string): boolean => /[a-z]/i.test(glob.replace(/(?<=.)\.[^.]*$/, ""));

const namesOf = (path: string): string[] => readPath(mask(path)).names;

const isGlobFor = (segment: string, name: string): boolean =>
  hasGlob(segment) && (globSegmentMatches(segment, name) || globSegmentMatches(foldName(segment), name));

const segmentMatches = (segment: string, name: string): boolean => foldName(unmask(segment)) === name || isGlobFor(segment, name);

/** segmentMatches for a segment whose folded name is known. */
const segmentIs = ({ raw, names }: Path, i: number, name: string): boolean => raw[i] !== undefined && (names[i] === name || isGlobFor(raw[i], name));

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
  if (seen.size === MAX_FOLDERS) throw new Error(`an agent folder holds more than ${MAX_FOLDERS} folders, the last one read is ${dir}`);
  seen.add(real);
  for (const entry of entriesOf(dir)) {
    if (entry.isFile() || PRUNED_DIRS.includes(entry.name) || (hasSkills && foldName(entry.name) === "skills")) continue;
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const place = { names: namesOf(realpath.of(path)), start };
      if (FILES_ON_DISK.isDirectory(path)) guarded.folders.push(place);
      else if (isMarkdown(path)) guarded.linkedFiles.push({ ...place, linkName: entry.name });
    }
    if (!isNestedProject(path)) addLinked(guarded, { dir: path, start, hasSkills: false }, realpath, seen);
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
  if (permissionFiles.some((names) => isPath(path, names))) return true;
  if (!PERMISSION_FILES.some((name) => segmentIs(path, last, name))) return false;
  if (hasGlob(path.raw[last]!) && !spellsName(path.raw[last]!)) return globReachesFile(path);
  return path.raw.some((_, i) => i < last && (segmentIs(path, i, ".pi") || isUnknown(path, i)));
}

/** Does a path that ends in a glob such as `*`, which spells no name, reach a permission file? Most folders below `.pi` hold none. */
function globReachesFile(path: Path): boolean {
  const folder = path.raw.slice(0, -1);
  const pi = folder.map((_, i) => segmentIs(path, i, ".pi")).lastIndexOf(true);
  if (pi < 0) return false;
  if (pi === folder.length - 1) return true;
  if (folder.some((segment) => hasGlob(segment) || segment.includes(DYNAMIC))) return pi === folder.length - 2; // `.pi/*/*`: the agent dir of a profile
  return PERMISSION_FILES.some((name) => existsSync(`/${folder.map(unmask).join("/")}/${name}`));
}

/** Is `path` a `.pi` folder or the agent dir? */
function isConfigFolder(path: Path, { permissionFiles }: Guarded): boolean {
  return segmentIs(path, path.raw.length - 1, ".pi") || permissionFiles.some((names) => isPath(path, names.slice(0, -1)));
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

/** Does `path` lie in a folder that its `.git`, `.pi` or `.agents` turns from an agent folder into a project of its own? */
const hidesAgents = ({ raw, names }: Path, guarded: Guarded): boolean =>
  names.some((name, i) => NESTED_MARKERS.includes(name) && isAgentPath({ raw: raw.slice(0, i), names: names.slice(0, i) }, guarded));

// ---------------------------------------------------------------- bash

function bashReason(target: CanonicalTarget, env: SelfEditEnv): string | undefined {
  const commands = target.tool === "PowerShell" ? readPowerShell(target.command ?? "", env) : readShell(target.command ?? "", env.home, env.cwd);
  const realpath = wordRealpath();
  const guarded = guardedPaths(env, realpath);
  const seen = new Set<string>();
  for (const command of commands) {
    for (const masked of namedPaths(command, guarded, realpath, seen)) {
      const path = readPath(masked);
      const kind = isPermissionFile(path, guarded) ? "permission file" : isAgentPath(path, guarded) ? "agent file or folder" : undefined;
      if (kind) return `It may reach the ${kind} ${unmask(masked).replaceAll(DYNAMIC, "…")}; to look at it, use the read tool`;
    }
  }
  return undefined;
}

/** PowerShell quotes in other ways and has other commands, so its text is also read as the plain tokens of one command. */
function readPowerShell(command: string, { home, cwd }: SelfEditEnv): SimpleCommand[] {
  const text = command.replaceAll("\\", "/");
  const tokens = text.split(/[\s'"`(){},;|&<>]+/).filter(Boolean);
  return [...readShell(text, home, cwd), { words: tokens.map((token) => ({ text: mask(token.replace(/^~(?=\/|$)/, home)) })), cwds: [mask(cwd)] }];
}

/** Every path (masked) that the words of a command may name, alone or with another word; those in `seen` were given before. */
function* namedPaths(command: SimpleCommand, guarded: Guarded, realpath: Realpath, seen: Set<string>): Generator<string> {
  const words = fileWords(command);
  const sources = sourcesIn(command, words);
  for (const [i, text] of [...words, ...(sources.isDownloading ? ["."] : [])].entries()) {
    if (WEB_ADDRESS.test(text)) continue;
    const isAfterAnyFile = sources.anyFile >= 0 && sources.anyFile < i;
    for (const cwd of command.cwds) {
      const key = [cwd, sources.isPlacing, sources.isDownloading, isAfterAnyFile, sources.names, text].join("\0");
      if (seen.has(key)) continue;
      seen.add(key);
      for (const path of partsOf(inFolder(text, cwd)).flatMap((part) => pathsOf(part, cwd, realpath))) {
        yield path;
        if (sources.names.length > 0 || isAfterAnyFile) yield* filesIn(path, sources, isAfterAnyFile, guarded);
      }
    }
  }
}

/** What a command may put in a folder that another word names: `cp x/permissions.json .pi`. */
type Sources = {
  isPlacing: boolean;
  isDownloading: boolean;
  /** Guarded names that end one of its words. */
  names: string[];
  /** Index of the first word that may stand for any file (`"$SRC"`, `x/*`) in a command that places files; else -1. */
  anyFile: number;
};

function sourcesIn(command: SimpleCommand, words: string[]): Sources {
  const uses = (programs: Set<string>) => command.words.some(({ text }) => programs.has(commandName(text)));
  const isPlacing = uses(PLACES);
  const fileNames = words.map(fileNamesOf);
  const isAnyName = (fileName: string) => fileName.includes(DYNAMIC) || (!spellsName(fileName) && isGlobFor(fileName, PERMISSION_FILES[0]!));
  const names = [...PERMISSION_FILES, ...(isPlacing ? [AGENT_FOLDER] : [])]
    .filter((name) => fileNames.flat().some((fileName) => !isAnyName(fileName) && segmentMatches(fileName, name)));
  return { isPlacing, isDownloading: uses(DOWNLOADS), names, anyFile: isPlacing ? fileNames.findIndex((each) => each.some(isAnyName)) : -1 };
}

/** The guarded files that a command with these sources may put in, or read from, the folder `path`. */
function filesIn(path: string, { isPlacing, isDownloading, names }: Sources, isAfterAnyFile: boolean, guarded: Guarded): string[] {
  const folder = readPath(path);
  const isConfig = isConfigFolder(folder, guarded);
  const mayHold = isConfig || isPlacing || (isDownloading && folder.raw.some((_, i) => isUnknown(folder, i)));
  const found = [...(mayHold ? names : []), ...(isConfig && isAfterAnyFile ? [PERMISSION_FILES[0]] : [])];
  return found.map((name) => `${path}/${name}`);
}

/** The words of a command that may name a file, or a web address. */
function fileWords({ words }: SimpleCommand): string[] {
  const program = programIndex(words);
  const roles = wordRoles(words);
  const isPrinting = program >= 0 && PRINTS.has(commandName(words[program]!.text));
  return words.filter(({ text, redirect }, i) => {
    const isCommandName = redirect === undefined && i <= program && !text.includes("/");
    // A search pattern or message names no file. What `echo` or a here-string passes on may: `echo P | xargs rm`.
    const mayNameFile = roles(i) !== "text" || (!/\s/.test(text) && (text.startsWith("/") || redirect === "<<<" || isPrinting));
    return !isCommandName && mayNameFile;
  }).map(({ text }) => text);
}

/** `word` and the parts of it that may be a path, also behind joined options: `-so.pi/x`. */
function partsOf(word: string): string[] {
  const attached = /^-[A-Za-z]/.test(word) ? word.match(/(?:[./~]|permissions|agents).*/is)?.[0] : undefined;
  return [...wordParts(word, PART_SEPARATOR), ...(attached ? [attached] : [])];
}

/** The last segment of each path in `word`; of a web address, without its query. */
function fileNamesOf(word: string): string[] {
  const path = WEB_ADDRESS.test(word) ? mask(unmask(word).replace(/[?#].*/s, "")) : word;
  return partsOf(path).flatMap((part) => readPath(part).raw.slice(-1));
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
    const spellings = [path, realpathLenient(path)].map((each) => readPath(mask(each)));
    if (spellings.some((each) => isPermissionFile(each, guarded))) return `It changes the permission file ${path}`;
    if (spellings.some((each) => hidesAgents(each, guarded))) return `It writes ${path}, which can hide the agent files beside it`;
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

  const fieldsBefore = parseFrontmatter(before ?? "");
  const fieldsAfter = parseFrontmatter(after);
  if (before !== undefined && JSON.stringify(fieldsBefore) === JSON.stringify(fieldsAfter)) return undefined; // no lookup reads more of the file

  const fileNames = [path, real, ...places.flatMap(({ linkName }) => linkName ?? [])];
  const names = new Set([fieldsBefore, fieldsAfter].flatMap((fields) =>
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
