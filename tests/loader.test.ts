import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRules } from "../loader.ts";

const fixtureDir = new URL("./fixtures/", import.meta.url);
const fixture = (name: string) => new URL(name, fixtureDir).pathname;

const paths = {
	piUser: fixture("pi-user.json"),
	piProject: fixture("pi-project.json"),
	piLocal: fixture("pi-local.json"),
	home: "/home/u",
	cwd: "/proj",
};

test("loader: union of the three pi scopes", async () => {
	const loaded = await loadRules(paths);
	assert.equal(loaded.sources.length, 4);
	// pi-defaults: 3 asks ; pi-user: 1 allow ; pi-project: 1 allow ; pi-local: 2 allow.
	assert.equal(loaded.rules.length, 7);
	assert.equal(loaded.issues.length, 0);
});

test("scope order is pi-defaults, pi-user, pi-project, pi-local", async () => {
	const loaded = await loadRules(paths);
	assert.deepEqual(loaded.useDefaults, { rules: true, floor: true });
	assert.deepEqual(loaded.sources.map((s) => s.scope), ["pi-defaults", "pi-user", "pi-project", "pi-local"]);
});

test("dedupe keeps one rule and records every source (provenance)", async () => {
	const loaded = await loadRules({
		...paths,
		piProject: fixture("pi-local.json"), // same allow rules as pi-local
	});
	const edit = loaded.rules.find((r) => r.spec === "Edit(src/**)");
	assert.ok(edit, "rule present");
	assert.deepEqual(edit.sources, [fixture("pi-local.json"), fixture("pi-local.json")]);
});

test("pi config keys parsed and merged local > project > user", async () => {
	const loaded = await loadRules(paths);
	assert.equal(loaded.keys.defaultMode, "bypassPermissions"); // pi-local wins
	assert.ok(loaded.floor.protectedPaths.includes("~/.ssh")); // bundled defaults + pi-user, deduped
	assert.equal(loaded.floor.protectedPaths.filter((p) => p === "~/.ssh").length, 1);
	assert.deepEqual(loaded.keys.productionSupport?.readOnlyBash, ["git status", "kubectl get"]); // pi-project only
	assert.deepEqual(loaded.keys.children, { policy: "inherit" }); // pi-local
});

test("missing files are absent scopes, not errors", async () => {
	const loaded = await loadRules({
		...paths,
		piProject: "/nonexistent/.pi/permissions.json",
		piLocal: "/nonexistent/.pi/permissions.local.json",
	});
	assert.equal(loaded.sources.length, 2); // pi-defaults + pi-user
	assert.equal(loaded.keys.defaultMode, "default"); // only pi-user carries keys now
});

test("broken arrays produce counted issues", async () => {
	const loaded = await loadRules({
		...paths,
		piProject: fixture("broken.json"),
	});
	const notArray = loaded.issues.find((i) => /not an array/.test(i.message));
	assert.ok(notArray, "allow=<object> flagged");
	const notString = loaded.issues.find((i) => /not a string/.test(i.message));
	assert.ok(notString, "non-string entry flagged");
});

test("loader never reads real paths when given injected ones", async () => {
	// Every path points at fixtures or nonexistent files — a load under this
	// config must be hermetic (the FS0 probe caveat, fixed by FS1).
	const loaded = await loadRules({
		...paths,
		piUser: "/nonexistent/x",
		piProject: "/nonexistent/x",
		piLocal: "/nonexistent/x",
	});
	assert.deepEqual(loaded.sources.map((s) => s.scope), ["pi-defaults"]);
	assert.equal(loaded.rules.length, 3, "only the bundled seed asks");
	assert.deepEqual(loaded.issues, []);
	assert.deepEqual(loaded.keys, {});
});

// ---------------------------------------------------------------------------
// R6 (review window): a corrupted scope file is an ISSUE, never a silent
// scope loss — other scopes still load, ⚠N + 🩺 surface the file.
// ---------------------------------------------------------------------------

test("R6: unparsable scope JSON surfaces as an issue and other scopes still load", async () => {
	const loaded = await loadRules({ ...paths, piProject: fixture("corrupt-scope.json") });
	// pi-project's rule is gone (treated as absent); pi-defaults 3 + pi-user 1 + pi-local 2 remain.
	assert.equal(loaded.rules.length, 6);
	assert.equal(loaded.issues.length, 1);
	assert.equal(loaded.issues[0]!.file, fixture("corrupt-scope.json"));
	assert.match(loaded.issues[0]!.message, /unparsable JSON/);
	assert.match(loaded.issues[0]!.message, /NOT loaded/);
	// The scope is still listed as a source (it exists and was read).
	assert.ok(loaded.sources.some((s) => s.file === fixture("corrupt-scope.json") && s.scope === "pi-project"));
});
