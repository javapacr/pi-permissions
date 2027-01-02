import { test } from "node:test";
import assert from "node:assert/strict";
import { join, relative } from "node:path";
import { boot, type Harness } from "./harness.ts";
import { watchedConfigFiles } from "../watch.ts";
import { loadRules } from "../loader.ts";
import { renderRulesSection } from "../diagnostics.ts";

// The tmpdir itself may contain "claude", so match Claude settings paths, not the word.
const CLAUDE_RE = /[.]claude(\/|$)|config\/claude(\/|$)/;

type Opts = Parameters<typeof boot>[0];

async function withHarness(opts: Opts, fn: (h: Harness) => Promise<void>) {
  const h = boot(opts);
  try {
    await fn(h);
  } finally {
    h.dispose();
  }
}

const rulesFile = (rules: { allow?: string[]; deny?: string[]; ask?: string[] }) =>
  JSON.stringify({ permissions: rules });

/** Seed the three Claude settings paths with deny, ask and allow rules. */
function seedClaudeAbs(h: Harness) {
  h.write(".claude/settings.json", rulesFile({ deny: ["Bash(echo denied *)"] }));
  h.write(".claude/settings.local.json", rulesFile({ ask: ["Bash(echo asked *)"] }));
  h.write(relative(h.cwd, join(h.home, ".config", "claude", "settings.json")), rulesFile({ allow: ["Bash(echo allowed *)"] }));
}

test("W1-01 Claude settings rules change no call in bypass mode", async () => {
  await withHarness({ flags: { "permission-mode": "bypassPermissions" } }, async (h) => {
    seedClaudeAbs(h);
    await h.sessionStart();
    assert.equal(await h.toolCall("bash", { command: "echo denied x" }), undefined, "claude deny must not block");
    assert.equal(await h.toolCall("bash", { command: "echo asked x" }), undefined, "claude ask must not prompt");
    assert.equal(h.dialogs.length, 0, "no dialog opened");
  });
});

test("W1-01 Claude allow rule does not skip the prompt in default mode", async () => {
  await withHarness({ flags: { "permission-mode": "default" } }, async (h) => {
    seedClaudeAbs(h);
    await h.sessionStart();
    await h.toolCall("bash", { command: "echo allowed $x" });
    assert.equal(h.dialogs.length, 1, "allow rule in a Claude file must not suppress the dialog");
  });
});

test("W1-02 watchedConfigFiles and watcher handles name no Claude path", async () => {
  await withHarness({ fakeWatch: true }, async (h) => {
    seedClaudeAbs(h);
    await h.sessionStart();
    const files = watchedConfigFiles(h.cwd);
    assert.ok(files.length > 0);
    assert.ok(!files.some((f) => CLAUDE_RE.test(f)), `watched: ${files.join(", ")}`);
    assert.ok(!h.fakeWatchHandles!.some((w) => CLAUDE_RE.test(w.file)), "no watcher on a Claude directory");

    const before = h.statuses.filter((s) => s.key === "permissions-rules").length;
    h.write(".claude/settings.json", rulesFile({ deny: ["Bash(echo *)"] }));
    h.fireWatchEvent(h.cwd, ".claude");
    h.fireWatchEvent(join(h.cwd, ".claude"), "settings.json");
    h.fireWatchEvent(join(h.home, ".config", "claude"), "settings.json");
    await h.toolCall("bash", { command: "echo hi" });
    assert.equal(h.statuses.filter((s) => s.key === "permissions-rules").length, before, "edit is not reloaded");
  });
});

test("W1-02 Claude file writes mark nothing dirty", async () => {
  await withHarness({ fakeWatch: true, projectConfig: { permissions: { allow: ["Bash(ls)"] } } }, async (h) => {
    await h.sessionStart();
    const before = h.statuses.filter((s) => s.key === "permissions-rules").length;
    h.write(".claude/settings.json", rulesFile({ deny: ["Bash(echo *)"] }));
    h.fireWatchEvent(h.cwd, ".claude");
    await h.toolCall("read", { path: `${h.cwd}/x` });
    assert.equal(h.statuses.filter((s) => s.key === "permissions-rules").length, before, "no reload, no status refresh");
  });
});

test("W1-03 loadRules sources and the rules section show only pi scopes", async () => {
  await withHarness({ userConfig: { permissions: { allow: ["Bash(ls)"] } } }, async (h) => {
    seedClaudeAbs(h);
    const loaded = await loadRules({ cwd: h.cwd, home: h.home, piUser: join(h.agentDir, "permissions.json") });
    assert.ok(loaded.sources.length > 0);
    assert.ok(loaded.sources.every((s) => s.scope.startsWith("pi-")), JSON.stringify(loaded.sources));
    assert.ok(!loaded.rules.some((r) => r.spec.includes("echo")), "Claude rules not loaded");

    const lines = renderRulesSection({
      mode: "default",
      modeOrigin: "flag",
      rules: loaded.rules,
      issues: loaded.issues,
      sources: loaded.sources,
      watchedDirs: [],
      reloadPending: false,
      loadedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.ok(lines.some((l) => l.includes("[pi user]")));
    assert.ok(!lines.some((l) => CLAUDE_RE.test(l)), lines.join("\n"));
  });
});
