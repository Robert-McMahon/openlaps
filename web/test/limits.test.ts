import assert from "node:assert/strict";
import { test } from "node:test";
import { stateOf } from "../src/limits.ts";

test("a low limit: under it is worse", () => {
  const oil = { critical_below: 30, warn_below: 45 };
  assert.equal(stateOf(29.9, oil), "critical");
  assert.equal(stateOf(30, oil), "warn");
  assert.equal(stateOf(45, oil), "ok");
});

test("a high limit: reaching it is enough", () => {
  const rpm = { warn_above: 6500, critical_above: 7000 };
  assert.equal(stateOf(6499, rpm), "ok");
  assert.equal(stateOf(6500, rpm), "warn");
  assert.equal(stateOf(7000, rpm), "critical");
});

test("a limit of zero counts", () => {
  assert.equal(stateOf(-1, { critical_below: 0 }), "critical");
});

test("no value, or no limits, is never shown as good", () => {
  assert.equal(stateOf(NaN, { warn_above: 1 }), "none");
  assert.equal(stateOf(5, undefined), "none");
});
