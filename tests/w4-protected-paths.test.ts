import { test } from "node:test";
import assert from "node:assert/strict";
import { boot } from "./harness.ts";
import { expandHome } from "../safety.ts";

type Harness = ReturnType<typeof boot>;

async function withHarness(opts: Parameters<typeof boot>[0], localConfig: unknown, fn: (h: Harness) => Promise<void>) {
  const h = boot(opts);
  try {
    if (localConfig !== undefined) h.write(".pi/permissions.local.json", JSON.stringify(localConfig));
    await fn(h);
  } finally {
    h.dispose();
  }
}

const blocked = async (h: Harness, tool: string, input: Record<string, unknown>) => {
  const verdict = await h.toolCall(tool, input);
  assert.equal(verdict?.block, true, `must block: ${tool} ${JSON.stringify(input)}`);
  assert.match(String(verdict?.reason), /safety floor/i, `reason must cite safety floor: ${JSON.stringify(verdict)}`);
};

const defaultsBlocked = async (h: Harness) => {
  await blocked(h, "read", { path: "~/.ssh/id_rsa" });
  await blocked(h, "bash", { command: "cat ~/.aws/credentials" });
};

test("W4-01 project protectedPaths adds to the defaults", async () => {
  await withHarness({ projectConfig: { protectedPaths: ["~/x"] } }, undefined, async (h) => {
    await blocked(h, "read", { path: "~/x/f" });
    await blocked(h, "bash", { command: "cat ~/x/f" });
    await defaultsBlocked(h);
  });
});

test("W4-02 user, project and local protectedPaths all apply", async () => {
  await withHarness(
    { userConfig: { protectedPaths: ["~/u"] }, projectConfig: { protectedPaths: ["~/p"] } },
    { protectedPaths: ["~/l"] },
    async (h) => {
      for (const dir of ["u", "p", "l"]) await blocked(h, "read", { path: `~/${dir}/f` });
      await defaultsBlocked(h);
    },
  );
});

test("W4-03 empty protectedPaths in any scope keeps the defaults", async () => {
  await withHarness(
    { userConfig: { protectedPaths: ["~/u"] }, projectConfig: { protectedPaths: [] } },
    { protectedPaths: [] },
    async (h) => {
      await blocked(h, "read", { path: "~/u/f" });
      await defaultsBlocked(h);
    },
  );
});

test("W4-04 expandHome maps ~ to home", () => {
  assert.equal(expandHome("~", "/home/u"), "/home/u");
  assert.equal(expandHome("~/x", "/home/u"), "/home/u/x");
});
