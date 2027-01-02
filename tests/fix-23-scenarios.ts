/**
 * Scenarios for comparing the mode a started agent ends up with between two
 * versions of this extension, from the parent's call to the booted child. Paths
 * are relative to the home directory, `A:` ones to the agent dir; the session
 * runs in code/proj.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Harness, HarnessOptions } from "./harness.ts";

type WithHarness = (opts: HarnessOptions, fn: (h: Harness) => Promise<void>) => Promise<void>;
export type Call = { form: "single" | "tasks" | "chain" | "workflow"; agent: string; cwd?: string; async?: boolean };
export type Scenario = {
  /** --permission-mode of the session. */
  mode?: string;
  files: Record<string, string>;
  call: Call;
  /** Written before the child boots: an edit, or what its worktree holds. */
  childFiles?: Record<string, string>;
  /** Which process is judged; default: the child of `call`. */
  then?: { grandchild: Call } | { resumedFrom: string } | { foreground: { mode?: string } };
  /** `code/` and `other/` lie outside the home directory. */
  outside?: boolean;
  /** An older pi-subagents, which names the agent in the environment. */
  envName?: boolean;
};
/** Mode of the judged agent, loosest highest; -1: a start was blocked. */
export type Outcome = -1 | 0 | 1 | 2;

const POLICY = "PI_PERMISSIONS_SPAWN_POLICY";
const tag = (name: string) => `<active_agent name="${name}"/>\n\nAgent body.`;

/** `projects`: where `code/` and `other/` lie, relative to the home directory. */
function put(h: Harness, files: Record<string, string>, projects: string): void {
  for (const [path, content] of Object.entries(files)) {
    const target = path.startsWith("A:") ? join(h.agentDir, path.slice(2)) : join(h.home, /^(code|other)\//.test(path) ? projects : "", path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

async function agentStart(h: Harness, name: string): Promise<void> {
  if (h.registrations.events.includes("before_agent_start")) await h.agentStart({ customPrompt: tag(name) });
}

async function modeOf(h: Harness): Promise<Outcome> {
  if (!(await h.toolCall("bash", { command: "touch x" }, false))?.block) return 2;
  return (await h.toolCall("write", { path: "a", content: "" }, false))?.block ? 0 : 1;
}

/** Make the call and the launch offer pi-subagents makes for its child; undefined when one is blocked. */
async function start(h: Harness, call: Call): Promise<{ cwdInHome: string; env: Record<string, string> } | undefined> {
  const child = { agent: call.agent, task: "t", ...(call.cwd ? { cwd: call.cwd } : {}) };
  const input: Record<string, unknown> = call.form === "single" ? { ...child, ...(call.async === undefined ? {} : { async: call.async }) }
    : call.form === "tasks" ? { tasks: [child] }
    : call.form === "chain" ? { options: { chain: [child] } }
    : { script: "…" };
  if ((await h.toolCall(call.form === "workflow" ? "subagent_workflow" : "subagent", input))?.block) return undefined;
  if (call.form !== "single" && process.env.PI_SUBAGENT_CHILD !== "1") {
    const offer = { workflowRunId: "r", key: "k", ...child, ...(call.async === undefined ? {} : { async: call.async }) };
    if ((await h.toolCall("subagent_launch", offer))?.block) return undefined;
  }
  const policy = process.env[POLICY];
  return {
    cwdInHome: relative(h.home, resolve(h.cwd, call.cwd ?? ".")),
    env: {
      ...(input.extensionBindings ? { PI_SUBAGENT_EXTENSION_BINDINGS: JSON.stringify(input.extensionBindings) } : {}),
      ...(policy ? { [POLICY]: JSON.stringify({ ...JSON.parse(policy), pid: 1 }) } : {}),
    },
  };
}

/** `agentName` names the agent pi-subagents starts for a call; it runs in the calling session's environment. */
export async function outcome(withHarness: WithHarness, s: Scenario, agentName: (call: Call, cwd: string) => string): Promise<Outcome> {
  if (!s.outside) return outcomeIn("", withHarness, s, agentName);
  const dir = mkdtempSync(join(tmpdir(), "piperm-o-"));
  try {
    return await outcomeIn(`../${basename(dir)}`, withHarness, s, agentName);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function outcomeIn(projects: string, withHarness: WithHarness, s: Scenario, agentName: (call: Call, cwd: string) => string): Promise<Outcome> {
  let result: Outcome = -1;
  const allow = { permissions: { allow: ["Agent", "subagent_launch", "subagent_workflow"] } };
  const session = { userConfig: allow, cwdInHome: join(projects, "code/proj"), ...(s.mode ? { flags: { "permission-mode": s.mode } } : {}) };
  const named = (name: string, env: Record<string, string>): Record<string, string> => ({ ...env, ...(s.envName ? { PI_SUBAGENT_CHILD_AGENT: name } : {}) });

  let started: Awaited<ReturnType<typeof start>>;
  let name = "";
  await withHarness(session, async (h) => {
    put(h, s.files, projects);
    await h.sessionStart();
    name = agentName(s.call, resolve(h.cwd, s.call.cwd ?? "."));
    started = await start(h, s.call);
    if (!started || !s.then || !("foreground" in s.then)) return;
    // Runs in the parent's process: same environment, and the policy is the parent's own.
    const env = { ...started.env, ...(process.env[POLICY] ? { [POLICY]: process.env[POLICY]! } : {}) };
    const flags = s.then.foreground.mode ? { "permission-mode": s.then.foreground.mode } : {};
    await withHarness({ userConfig: allow, cwdInHome: started.cwdInHome, env, flags, systemPrompt: tag(name) }, async (child) => {
      put(child, { ...s.files, ...s.childFiles }, projects);
      await child.sessionStart();
      await agentStart(child, name);
      result = await modeOf(child);
    });
  });
  if (!started || (s.then && "foreground" in s.then)) return result;

  const env = named(name, started.env);
  if (s.then && "resumedFrom" in s.then && env[POLICY]) {
    env[POLICY] = JSON.stringify({ pid: 1, mode: s.then.resumedFrom, agentModes: {}, spawnedModes: {} });
  }
  let nested: Awaited<ReturnType<typeof start>>;
  await withHarness({ child: true, userConfig: allow, cwdInHome: started.cwdInHome, env }, async (h) => {
    put(h, { ...s.files, ...s.childFiles }, projects);
    await h.sessionStart();
    await agentStart(h, name);
    if (!s.then || !("grandchild" in s.then)) {
      result = await modeOf(h);
      return;
    }
    const { grandchild } = s.then;
    name = agentName(grandchild, resolve(h.cwd, grandchild.cwd ?? "."));
    nested = await start(h, grandchild);
  });
  if (!nested) return result;
  await withHarness({ child: true, userConfig: allow, cwdInHome: nested.cwdInHome, env: named(name, nested.env) }, async (h) => {
    put(h, { ...s.files, ...s.childFiles }, projects);
    await h.sessionStart();
    await agentStart(h, name);
    result = await modeOf(h);
  });
  return result;
}

// ------------------------------------------------------------ generator

const MODES = ["default", "acceptEdits", "bypassPermissions"];
const DIRS = [
  "code/proj/.pi/agents", "code/proj/.pi/agents", "code/proj/.agents", "code/proj/.pi/agents/team", "code/proj/sub/.pi/agents",
  "code/.pi/agents", "other/.pi/agents", ".agents", ".pi/agents", "A:agents", "scan",
];
const NAMES = ["worker", "w", "coder", "team.worker", "helper"];

/** Repeatable random scenarios: the same seed gives the same list. */
export function* scenarios(seed: number, count: number): Generator<Scenario> {
  let state = seed;
  const random = () => { // mulberry32
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const maybe = (chance: number, text: string) => (random() < chance ? text : "");
  const definition = () => `---\n${maybe(0.9, `name: ${pick(["worker", "worker", "worker", "helper"])}\n`)}${maybe(0.85, "description: d\n")}`
    + `${maybe(0.4, pick(["aliases: w\n", "aliases: helper, w\n", "aliases:\n  - w\n"]))}${maybe(0.15, "package: team\n")}`
    + `${maybe(0.15, `async: ${pick(["true", "false"])}\n`)}${maybe(0.75, `permissionMode: ${pick(MODES)}\n`)}---\nBody.\n`;
  const agentFiles = (most: number) => Object.fromEntries(Array.from({ length: Math.floor(random() * (most + 1)) }, () =>
    [`${pick(DIRS)}/${pick(["worker", "worker", "helper", "a"])}.md`, definition()]));
  const config = () => JSON.stringify({
    ...(random() < 0.3 ? { defaultMode: pick(MODES) } : {}),
    permissions: { allow: ["Agent", "subagent_launch", "subagent_workflow"] },
    children: { agentModes: Object.fromEntries(Array.from({ length: Math.floor(random() * 3) }, () => [pick(NAMES), pick(MODES)])) },
  });
  const call = (): Call => ({
    form: pick(["single", "single", "tasks", "chain", "workflow"] as const),
    agent: pick(NAMES),
    ...(random() < 0.4 ? { cwd: pick(["sub", "../../other"]) } : {}),
    ...(random() < 0.15 ? { async: pick([true, false]) } : {}),
  });
  for (let i = 0; i < count; i++) {
    const files = {
      ...agentFiles(4),
      ...(random() < 0.6 ? { [pick(["code/proj/.pi/permissions.json", "code/proj/.pi/permissions.json", "A:permissions.json"])]: config() } : {}),
      ...(random() < 0.2 ? { "other/.pi/permissions.json": config() } : {}),
      ...(random() < 0.3 ? { "A:settings.json": JSON.stringify({ subagents: { agentScanDirs: [pick(["~/scan", "~/.pi/agents", "~/code/.pi/agents"])] } }) } : {}),
    };
    yield {
      ...(random() < 0.8 ? { mode: pick(MODES) } : {}),
      files,
      call: call(),
      ...(random() < 0.25 ? { childFiles: agentFiles(2) } : {}),
      ...pick<Pick<Scenario, "then">>([
        {}, {}, {}, {}, { then: { grandchild: call() } }, { then: { grandchild: call() } }, { then: { resumedFrom: pick(MODES) } },
        { then: { foreground: random() < 0.5 ? {} : { mode: pick(MODES) } } },
      ]),
      ...(random() < 0.1 ? { envName: true } : {}),
    };
  }
}
