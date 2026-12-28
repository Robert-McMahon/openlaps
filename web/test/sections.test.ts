import assert from "node:assert/strict";
import { test } from "node:test";
import { cornerRows, figures, pieces, type LapLine, type Section } from "../src/sections.ts";

/** A lap of `extent` metres at speeds given per 100 m, sampled every metre. */
function lapOf(extent: number, speedAtMetre: (m: number) => number): LapLine {
  const t: number[] = [0];
  for (let m = 1; m <= extent; m++) t.push(t[m - 1] + 1000 / speedAtMetre(m - 0.5));
  const metreAt = (ms: number) => {
    let m = 0;
    while (m < extent && t[m + 1] <= ms) m++;
    return m;
  };
  return {
    extent,
    timeAt: (metres) => {
      const m = Math.min(Math.floor(metres), extent - 1);
      return t[m] + (metres - m) * (t[m + 1] - t[m]);
    },
    speedAt: (ms) => speedAtMetre(metreAt(ms)),
    slowest: (from, to) => {
      let low = Infinity;
      for (let m = metreAt(from); m <= metreAt(to) && m < extent; m++) low = Math.min(low, speedAtMetre(m));
      return low;
    },
  };
}

const corner: Section = { name: "T1", kind: "corner", start: 0.1, end: 0.3 };
const overTheLine: Section = { name: "Str 0-1", kind: "straight", start: 0.9, end: 0.1 };

test("a section is one run of the lap, or two when it spans the start line", () => {
  assert.deepEqual(pieces(corner, 1000), [[100, 300]]);
  assert.deepEqual(pieces(overTheLine, 1000), [
    [900, 1000],
    [0, 100],
  ]);
});

test("time, entry, minimum and exit of a corner", () => {
  // 20 m/s, but 10 m/s from 200 m to 250 m.
  const lap = lapOf(1000, (m) => (m >= 200 && m < 250 ? 10 : 20));
  const got = figures(corner, lap)!;
  assert.ok(Math.abs(got.time - (150 / 20 + 50 / 10)) < 1e-6);
  assert.equal(got.entry, 20);
  assert.equal(got.minimum, 10);
  assert.equal(got.exit, 20);
});

test("a section over the start line adds both ends of the lap", () => {
  const lap = lapOf(1000, (m) => (m >= 900 ? 25 : 20));
  const got = figures(overTheLine, lap)!;
  assert.ok(Math.abs(got.time - (100 / 25 + 100 / 20)) < 1e-6);
  assert.equal(got.entry, 25);
  assert.equal(got.minimum, 20);
});

test("sections follow the lap's own length, not the map's", () => {
  // The same fractions on a lap that measured 2 % short.
  const short = lapOf(980, () => 20);
  assert.ok(Math.abs(figures(corner, short)!.time - (0.2 * 980) / 20) < 1e-6);
});

test("time lost is the lap less the reference, and absent without one", () => {
  const reference = lapOf(1000, () => 20);
  const lap = lapOf(1000, (m) => (m >= 100 && m < 300 ? 16 : 20));
  const [row] = cornerRows([corner], lap, reference);
  assert.ok(Math.abs(row.lost! - (200 / 16 - 200 / 20)) < 1e-6);
  assert.equal(cornerRows([corner], lap, null)[0].lost, null);
  assert.equal(cornerRows([corner], null, null)[0].lap, null);
});

test("a section the car did not drive all of has no figures", () => {
  const lap = lapOf(1000, () => 20);
  assert.equal(figures(corner, { ...lap, to: 250 }), null); // into the pits
  assert.equal(figures(corner, { ...lap, from: 150 }), null); // out of them
  assert.ok(figures(corner, { ...lap, from: 90, to: 320 }));
  // Two laps never measure quite the same.
  assert.ok(figures(overTheLine, { ...lap, to: 995 }));
});
