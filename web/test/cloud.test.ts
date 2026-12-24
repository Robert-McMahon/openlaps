import assert from "node:assert/strict";
import { test } from "node:test";
import { pairG, reach, tenths } from "../src/cloud.ts";

test("samples are averaged over tenths of a second", () => {
  const got = tenths([1000, 1030, 1060, 1100, 1250], [1, 2, 3, 10, NaN]);
  assert.deepEqual(got, { t: [1000, 1100], v: [2, 10] });
});

test("the two channels pair by time, and a point needs both", () => {
  const cloud = pairG([100, 200, 300], [0.1, 0.2, 0.3], [200, 300], [-1, -2], (t) => t / 100);
  assert.equal(cloud.n, 2);
  assert.deepEqual([...cloud.lateral.slice(0, 2)], [0.2, 0.3]);
  assert.deepEqual([...cloud.longitudinal.slice(0, 2)], [-1, -2]);
  assert.deepEqual([...cloud.x.slice(0, 2)], [2, 3]);
});

test("the plot reaches a round ring past the points, and never less than 1 g", () => {
  const cloud = (g: number[]) => pairG(g, g, g, g.map(() => 0), (t) => t);
  assert.equal(reach([null]), 1);
  assert.equal(reach([cloud([0.2, 0.4])]), 1);
  assert.equal(reach([cloud([0.2, 1.2])]), 1.5);
});

test("one stray point in hundreds does not set the scale", () => {
  const g = Array.from({ length: 400 }, (_, i) => (i === 0 ? 6 : 0.9));
  assert.equal(reach([pairG(g, g, g, g.map(() => 0), (t) => t)]), 1);
});
