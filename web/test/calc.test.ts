import assert from "node:assert/strict";
import { test } from "node:test";
import { ratio, type Ratio } from "../src/calc.ts";

const rule: Ratio = { of: "car.oil_pressure", to: "car.rpm", scale: 1000, over_ms: 1000, to_at_least: 500 };

test("both channels are averaged over the interval, then divided", () => {
  const pressure = { t: [1000, 1500, 2100], v: [40, 60, 70] };
  const rpm = { t: [1200, 1800, 2000, 2900], v: [4000, 6000, 7000, 7000] };
  assert.deepEqual(ratio(pressure, rpm, rule), { t: [1000, 2000], v: [10, 10] });
});

test("an interval needs both channels, and an engine that is turning", () => {
  const pressure = { t: [1000, 2000, 3000], v: [50, 5, 50] };
  const rpm = { t: [1000, 2000], v: [5000, 200] };
  assert.deepEqual(ratio(pressure, rpm, rule), { t: [1000], v: [10] });
});

test("history that is already coarser is divided at its own interval", () => {
  const pressure = { t: [0, 60_000], v: [50, 60] };
  const rpm = { t: [0, 60_000], v: [5000, 4000] };
  assert.deepEqual(ratio(pressure, rpm, rule, 60_000), { t: [0, 60_000], v: [10, 15] });
});
