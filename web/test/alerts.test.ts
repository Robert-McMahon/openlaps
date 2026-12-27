import assert from "node:assert/strict";
import { test } from "node:test";
import { describe } from "../src/alerts.ts";

const oil = { name: "Oil pressure low", summary: "under 20 psi", severity: "critical", age_s: 42, acknowledged: false };
const temp = { name: "Coolant hot", summary: "", severity: "warning", age_s: 600, acknowledged: true };

test("no notifier hides the strip, and an empty list is only clear while rules report in", () => {
  assert.equal(describe({ available: false }).state, "hidden");
  assert.equal(describe({ available: true, reachable: true, watching: true, active: [] }).text, "No alerts");
  assert.equal(describe({ available: true, reachable: true, watching: false, active: [] }).state, "unknown");
  assert.equal(describe({ available: true, reachable: false, active: [] }).state, "unknown");
  assert.equal(describe(null).state, "unknown");
});

test("the worst severity colours the strip and the first alerts are named", () => {
  const one = describe({ available: true, reachable: true, watching: true, active: [temp] });
  assert.deepEqual([one.state, one.text], ["warning", "1 alert: Coolant hot"]);
  const many = describe({ available: true, reachable: true, watching: true, active: [oil, temp, temp] });
  assert.deepEqual([many.state, many.text], ["critical", "3 alerts: Oil pressure low, Coolant hot, +1"]);
  assert.match(many.detail, /Oil pressure low \(critical, 42 s\): under 20 psi/);
  assert.match(many.detail, /Coolant hot \(warning, 10 min, acknowledged\)/);
});
