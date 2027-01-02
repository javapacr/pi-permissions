/**
 * Scenarios for comparing the mode of an agent below a foreground lead, with
 * and without the guard in that lead. Without it nothing of this extension runs
 * there, as on main before #29. Files and calls come from fix-23-scenarios.ts.
 */

import { relative, resolve } from "node:path";
import { agentStart, modeOf, put, scenarios, start, tag, type Call, type Outcome, type Scenario, type WithHarness } from "./fix-23-scenarios.ts";

export type LeadScenario = {
  base: Scenario;
  /** children.agentModes of the lead, in the user's file. */
  lead?: string;
  /** The lead runs in another project, whose file sets these modes. */
  elsewhere?: Record<string, string>;
  /** What the lead starts in the background; its own child starts `grandchild`. */
  call: Call;
  grandchild?: Call;
  /** The session has started the same agent itself before. */
  before: boolean;
  /** Sessions have files. */
  saved: boolean;
};

export const agentFor = (call: Call) => ({ w: "worker", coder: "worker" })[call.agent] ?? call.agent;
const POLICY = "PI_PERMISSIONS_SPAWN_POLICY";

export async function leadOutcome(withHarness: WithHarness, s: LeadScenario, guarded: boolean): Promise<Outcome> {
  const permissions = { allow: ["Agent", "subagent_launch", "subagent_workflow"] };
  const userConfig = { permissions, children: { agentModes: s.lead ? { lead: s.lead } : {} } };
  const files = { ...s.base.files, ...(s.elsewhere ? { "other/.pi/permissions.json": JSON.stringify({ permissions, children: { agentModes: s.elsewhere } }) } : {}) };
  const leadDir = s.elsewhere ? "other" : "code/proj";
  const own = (name: string, parent: string) => ({ session: s.saved ? { file: `/s/${name}`, parent: `/s/${parent}` } : {} });
  let result: Outcome = -1;
  await withHarness({ userConfig, cwdInHome: "code/proj", ...own("top", ""), ...(s.base.mode ? { flags: { "permission-mode": s.base.mode } } : {}) }, async (top) => {
    put(top, files);
    await top.sessionStart();
    if (s.before) await start(top, { ...s.call, form: "single", async: true });
    if ((await top.toolCall("subagent", { agent: "lead", task: "t", async: false, ...(s.elsewhere ? { cwd: "../../other" } : {}) }))?.block) return;
    /** Boots a background child; its environment is a copy of the one its parent's process has now. */
    const background = async (call: Call, started: { cwdInHome: string; env: Record<string, string> }, parent: string, depth: number): Promise<void> => {
      const name = agentFor(call);
      await withHarness({ child: true, userConfig, cwdInHome: started.cwdInHome, env: started.env, ...own(`child${depth}`, parent) }, async (child) => {
        put(child, { ...files, ...s.base.childFiles });
        await child.sessionStart();
        await agentStart(child, name);
        if (!s.grandchild || depth > 0) {
          result = await modeOf(child);
          return;
        }
        const next = await start(child, s.grandchild);
        if (next) await background(s.grandchild, next, `child${depth}`, depth + 1);
      });
    };
    if (!guarded) {
      const env = { [POLICY]: JSON.stringify({ ...JSON.parse(process.env[POLICY]!), pid: 1 }) };
      await background(s.call, { cwdInHome: relative(top.home, resolve(top.home, leadDir, s.call.cwd ?? ".")), env }, "lead", 0);
      return;
    }
    await withHarness({ required: true, userConfig, cwdInHome: leadDir, env: { [POLICY]: process.env[POLICY]! }, systemPrompt: tag("lead"), ...own("lead", "top") }, async (lead) => {
      put(lead, files);
      await lead.sessionStart();
      await agentStart(lead, "lead");
      const started = await start(lead, s.call);
      if (started) await background(s.call, started, "lead", 0);
    });
  });
  return result;
}

const MODES = [undefined, "default", "acceptEdits", "bypassPermissions", "bypassPermissions"];

export function* leadScenarios(seed: number, count: number): Generator<LeadScenario> {
  let index = 0;
  for (const base of scenarios(seed, count)) {
    const bits = Math.imul(seed + ++index, 2654435761) >>> 0;
    const lead = MODES[bits % MODES.length];
    const name = (at: number) => ["worker", "w", "helper", "team.worker"][(bits >>> at) % 4]!;
    const elsewhere = (bits >>> 4) % 2 === 0;
    yield {
      base, ...(lead ? { lead } : {}),
      ...(elsewhere ? { elsewhere: { [name(16)]: MODES[1 + (bits >>> 18) % 4]!, [name(21)]: MODES[1 + (bits >>> 23) % 4]! } } : {}),
      // Mostly back into the first project, where the lead's file does not count.
      call: { ...base.call, ...(elsewhere && (bits >>> 26) % 4 > 0 ? { cwd: "../code/proj" } : {}), async: true },
      ...(base.then && "grandchild" in base.then ? { grandchild: { ...base.then.grandchild, async: true } } : {}),
      before: (bits >>> 8) % 4 === 0, saved: (bits >>> 12) % 5 !== 0,
    };
  }
}
