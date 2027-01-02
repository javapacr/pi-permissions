// Stand-in for pi-subagents' launch check, which knows an agent's real name. Here only `traced` has one.
export async function resolveSubagentLaunchContract({ agent, projectTrusted }: { agent: string; cwd: string; projectTrusted?: boolean }) {
  if (agent === "typo") return { ok: false, code: "missing_agent" };
  return agent === "traced" ? { ok: true, contract: { agent: { name: projectTrusted === false ? "traced-user" : "traced-real" } } } : { ok: false, code: "ambiguous_agent" };
}
