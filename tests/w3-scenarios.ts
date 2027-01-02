/**
 * #40: the scenarios of fix-23-scenarios.ts with and without what a project
 * sets for subagents, and with settings of the user's own beside it.
 */

import { homedir } from "node:os";
import { agentDefinition } from "../child.ts";
import { outcome, scenarios, type Call, type Outcome, type Scenario } from "./fix-23-scenarios.ts";

type Files = Record<string, string>;
type WithHarness = Parameters<typeof outcome>[0];

const USER_CONFIG = "A:permissions.json";
const isProjectPath = (path: string) => /^(code|other)\//.test(path);

/** The files without a project's `children` blocks and agent files; the folders they were in stay. */
function withoutProjectFiles(files: Files): Files {
  return Object.fromEntries(Object.entries(files).map(([path, content]) => {
    if (!isProjectPath(path)) return [path, content];
    if (/\/permissions(\.local)?\.json$/.test(path)) return [path, JSON.stringify({ ...JSON.parse(content), children: undefined })];
    return [path.replace(/\/\.(pi\/agents|agents)\/.*/, "/file"), /\/\.(pi\/agents|agents)\//.test(path) ? "" : content];
  }));
}

export const withoutProject = (s: Scenario): Scenario => ({
  ...s,
  files: withoutProjectFiles(s.files),
  ...(s.childFiles ? { childFiles: withoutProjectFiles(s.childFiles) } : {}),
});

/** The same starts, all in the background: a refused foreground start shows no mode. */
function inBackground(s: Scenario): Scenario {
  const background = (files: Files): Files => Object.fromEntries(Object.entries(files).map(([path, content]) => [path, content.replace(/^async: .*\n/m, "")]));
  const { async: _, ...call } = s.call;
  const then = s.then && "grandchild" in s.then ? { grandchild: { ...s.then.grandchild, async: true } } : s.then;
  return { ...s, call, files: background(s.files), ...(s.childFiles ? { childFiles: background(s.childFiles) } : {}), ...(then ? { then } : {}) };
}

/** The agent pi-subagents starts for a call, by full name; the called name where no file is found. */
const startedName = ({ agent }: Call, cwd: string): string =>
  agentDefinition({ agentName: agent, cwd, home: homedir(), agentDir: process.env.PI_CODING_AGENT_DIR! })?.names[0] ?? agent;

/** The folders a call can name: a start from a folder that does not exist is not recorded. */
const FOLDERS = { "code/proj/sub/file": "", "other/file": "" };

export const modeIn = (withHarness: WithHarness, s: Scenario): Promise<Outcome> =>
  outcome((opts, run) => withHarness({ ...opts, fakeWatch: true, userConfig: { ...opts.userConfig, useDefaults: false } }, run), { ...s, files: { ...FOLDERS, ...s.files } }, startedName);

/** The loosest mode the agent may have: the one it has without the project's settings. */
export async function limitOf(withHarness: WithHarness, s: Scenario): Promise<Outcome> {
  const without = withoutProject(s);
  const limit = await modeIn(withHarness, without);
  return limit === -1 ? modeIn(withHarness, inBackground(without)) : limit;
}

/** What a project sets, set by the user instead. */
function asUserFiles(files: Files): Files {
  return Object.fromEntries(Object.entries(files).map(([path, content]) => {
    if (!isProjectPath(path)) return [path, content];
    if (path.endsWith("permissions.json")) return [USER_CONFIG, JSON.stringify({ ...JSON.parse(content), useDefaults: false })];
    return [path.replace(/^.*\/\.(pi\/agents|agents)\//, path.includes("/.agents/") ? "A:agents/" : ".agents/"), content];
  }));
}

/** The project's settings in its local file instead. */
const inLocalFile = (files: Files): Files =>
  Object.fromEntries(Object.entries(files).map(([path, content]) => [isProjectPath(path) ? path.replace(/\/permissions\.json$/, "/permissions.local.json") : path, content]));

/** Repeatable random scenarios where the user and the project both set modes; every third project lies outside the home directory. */
export function* projectScenarios(seed: number, count: number): Generator<Scenario> {
  const users = scenarios(seed + 1, Infinity);
  let yielded = 0;
  for (const s of scenarios(seed, Infinity)) {
    if (yielded === count) return;
    const user = users.next().value as Scenario;
    const files = { ...asUserFiles(user.files), ...(yielded % 4 === 3 ? inLocalFile(s.files) : s.files) };
    if (JSON.stringify(withoutProjectFiles(files)) === JSON.stringify(files)) continue;
    yield { ...s, files, ...(yielded++ % 3 === 2 ? { outside: true } : {}) };
  }
}
