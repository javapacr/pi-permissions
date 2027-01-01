import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUILT_IN_MODES,
  DEFAULT_MODE,
  SHIFT_TAB_ORDER,
  isValidMode,
  normalizeMode,
} from "../modes.ts";

test("default startup mode is bypassPermissions (D4)", () => {
  assert.equal(DEFAULT_MODE, "bypassPermissions");
});

test("FS2 mode set: the 3 modes, plan deleted (D1)", () => {
  assert.deepEqual(
    BUILT_IN_MODES.map((m) => m.id),
    ["default", "acceptEdits", "bypassPermissions"],
  );
});

test("Shift+Tab cycle order: default → acceptEdits → bypass", () => {
  assert.deepEqual(SHIFT_TAB_ORDER, ["default", "acceptEdits", "bypassPermissions"]);
});

test("normalizeMode: valid passes through, unknown/absent falls back (incl. plan)", () => {
  assert.equal(normalizeMode("default"), "default");
  assert.equal(normalizeMode("garbage"), DEFAULT_MODE);
  assert.equal(normalizeMode("plan"), DEFAULT_MODE);
  assert.equal(normalizeMode(undefined, "default"), "default");
  assert.equal(isValidMode("acceptEdits"), true);
  assert.equal(isValidMode("plan"), false);
});
