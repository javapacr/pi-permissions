// Stand-in for pi-subagents' launch check, which knows an agent's real name. Here only `traced` has one.
export async function resolveSubagentLaunchContract({ agent }: { agent: string; cwd: string }) {
  return agent === "traced" ? { ok: true, contract: { agent: { name: "traced-real" } } } : { ok: false };
}
