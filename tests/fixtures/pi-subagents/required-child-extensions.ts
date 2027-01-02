// Stand-in for pi-subagents' own file: the same registry key and the same refusals, without its input checks.
import { realpathSync } from "node:fs";

type Input = { sessionId: string; extensions: Array<{ id: string; path: string }>; requireForAllRunners?: boolean };

const KEY = Symbol.for("pi-subagents.required-child-extensions.v1");

export function registry(): Map<string, Array<{ id: string; path: string }>> {
  const root = globalThis as unknown as Record<symbol, { version: 1; bySession: Map<string, Array<{ id: string; path: string }>> } | undefined>;
  return (root[KEY] ??= { version: 1, bySession: new Map() }).bySession;
}

export function registerRequiredChildExtensions({ sessionId, extensions }: Input) {
  if (!sessionId) throw new Error("Required child extension registration requires a non-empty trimmed sessionId");
  const entries = extensions.map(({ id, path }) => ({ id, path: realpathSync(path) }));
  if (registry().has(sessionId)) throw new Error(`Required child extensions are already registered for session '${sessionId}'; dispose them first.`);
  registry().set(sessionId, entries);
  return { dispose: () => void (registry().get(sessionId) === entries && registry().delete(sessionId)) };
}
