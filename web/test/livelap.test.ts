import assert from "node:assert/strict";
import { test } from "node:test";
import { Placer, Ruler } from "../src/align.ts";
import { LapData, type LapInfo } from "../src/lapdata.ts";
import { LiveLap } from "../src/livelap.ts";
import type { Series } from "../src/series.ts";

// A circuit of 1000 m: a circle, driven at 20 m/s unless told otherwise.
const LENGTH = 1000;
const RADIUS = LENGTH / (2 * Math.PI);
const LAT0 = -33;
const PER_LON = 111_320 * Math.cos((LAT0 * Math.PI) / 180);
/** The place `metres` round, `off` metres outside the line. */
function ground(metres: number, off = 0): [number, number] {
  const angle = (metres / LENGTH) * 2 * Math.PI;
  const r = RADIUS + off;
  return [LAT0 + (r * Math.sin(angle)) / 111_320, 116 + (r * Math.cos(angle)) / PER_LON];
}
const STEP_MS = 50;
const info = (lap: number, start: number, end: number): LapInfo => ({
  lap,
  start_ms: start,
  end_ms: end,
  time_s: (end - start) / 1000,
  kind: "flying",
  clean: true,
  driver: null,
  stint: 1,
});
const col = (t: number[], v: number[]) => {
  const avg = Float64Array.from(v);
  return { t: Float64Array.from(t), avg, min: avg, max: avg };
};

/** A finished lap at a constant speed, whose own distance is out by `scale`. */
function finished(lap: number, start: number, speed = 20, scale = 1): LapData {
  const end = start + (LENGTH / speed) * 1000;
  const data = new LapData("s", info(lap, start, end));
  const t: number[] = [];
  const at: number[] = [];
  for (let ms = start; ms <= end; ms += STEP_MS) {
    t.push(ms);
    at.push(((ms - start) / 1000) * speed);
  }
  data.setColumns("position.lat", col(t, at.map((m) => ground(m)[0])));
  data.setColumns("position.lon", col(t, at.map((m) => ground(m)[1])));
  data.setColumns("car.rpm", col(t, at));
  data.setColumns("timing.distance", col(t, at.map((m) => m * scale)));
  return data;
}

/** Sends a drive to a live lap: call `drive` for each stretch of it. */
class Car {
  t = 1_000_000;
  place = 0;
  metres = 0;
  lapStart = this.t;
  readonly live: LiveLap;
  sent = 0;
  constructor(held: string[] = ["lap.in_pit", "lap.sector"]) {
    this.live = new LiveLap((name) => held.includes(name));
    this.live.want(["car.rpm", "lap.sector"]);
  }
  /** Drive `metres` at `speed`; `off` metres outside the line; `heard` false for a silence. */
  drive(metres: number, { speed = 20, off = 0, heard = true, crosses = true, scale = 1 } = {}): void {
    const steps = Math.round(metres / ((speed * STEP_MS) / 1000));
    for (let i = 0; i < steps; i++) {
      this.t += STEP_MS;
      const by = (speed * STEP_MS) / 1000;
      this.place += by;
      this.metres += by * scale;
      if (this.place >= LENGTH - 1e-6) {
        this.place -= LENGTH;
        if (crosses) {
          this.metres = 0;
          this.lapStart = this.t;
        }
      }
      if (heard) this.send(off);
    }
    this.live.advance();
  }
  stop(seconds: number, off = 0): void {
    for (let i = 0; i < (seconds * 1000) / STEP_MS; i++) {
      this.t += STEP_MS;
      this.send(off);
    }
    this.live.advance();
  }
  pit(v: number): void {
    this.live.take("lap.in_pit", this.t, v);
  }
  private send(off: number): void {
    const [lat, lon] = ground(this.place, off);
    // Another batch, ahead of the position it goes with.
    this.live.take("car.rpm", this.t, this.place);
    this.live.take("position.lat", this.t, lat);
    this.live.take("position.lon", this.t, lon);
    this.live.take("timing.distance", this.t, this.metres);
    this.live.take("timing.lap_elapsed", this.t, (this.t - this.lapStart) / 1000);
    this.sent++;
  }
}

const near = (got: number, want: number, by: number) =>
  assert.ok(Math.abs(got - want) <= by, `${got} is not within ${by} of ${want}`);
/** The speed trace holds the place it was sent from: how far out is it drawn? */
const worst = (s: Series) => {
  let most = 0;
  s.forRange(-Infinity, Infinity, (x, _lo, _hi, v) => {
    if (!Number.isNaN(v)) most = Math.max(most, Math.abs(x - v));
  });
  return most;
};

test("a position is placed on the reference lap, not at the car's own distance", () => {
  const ruler = finished(1, 0).ruler()!;
  const placer = new Placer(ruler);
  placer.startAtLine();
  for (let m = 0; m <= 900; m++) near(placer.place(...ground(m, 5), m * 1.02), m, 0.6);
  assert.ok(placer.matched);
});

test("off the line the car goes on by its own distance until it is back", () => {
  const placer = new Placer(finished(1, 0).ruler()!);
  placer.startAtLine();
  for (let m = 0; m <= 300; m++) placer.place(...ground(m), m);
  for (let m = 301; m <= 500; m++) near(placer.place(...ground(m, 40), m * 1.0), m, 1);
  assert.equal(placer.matched, false);
  near(placer.place(...ground(501), 501), 501, 0.6);
  assert.ok(placer.matched);
});

test("a car that could be anywhere is found once it moves, and by the way it is going", () => {
  const placer = new Placer(finished(1, 0).ruler()!);
  placer.seek();
  assert.ok(Number.isNaN(placer.place(...ground(600), 10)));
  near(placer.place(...ground(603), 13), 603, 0.6);
  placer.seek();
  placer.place(...ground(600), 10);
  // The wrong way round is not on this lap.
  assert.ok(Number.isNaN(placer.place(...ground(596), 14)));
});

test("a finished lap is put on the reference lap's distance, and back on its own", () => {
  const reference = finished(1, 0, 20);
  const lap = finished(2, 100_000, 25, 1.01);
  near(lap.extent("distance"), 1010, 0.1);
  lap.alignTo(reference.ruler());
  near(lap.extent("distance"), 1000, 1);
  // 40 s against 50 s: a fifth of the way round is 2 s gained.
  near(lap.delta(reference, "distance")!.valueAt(200), -2, 0.06);
  lap.alignTo(null);
  near(lap.extent("distance"), 1010, 0.1);
});

test("a lap that starts in the pits is placed from where it leaves them", () => {
  const reference = finished(1, 0, 20);
  // Stopped for 10 s off the track, then out at 150 m and round to the line.
  const out = 110_000;
  const lap = new LapData("s", { ...info(3, 100_000, out + 42_500), kind: "stop", out_ms: out });
  const t: number[] = [];
  const place: number[] = [];
  for (let ms = 100_000; ms <= out + 42_500; ms += STEP_MS) {
    t.push(ms);
    place.push(150 + (Math.max(ms - out, 0) / 1000) * 20);
  }
  const at = place.map((m, i) => ground(m, t[i] < out ? 40 : 0));
  lap.setColumns("position.lat", col(t, at.map((p) => p[0])));
  lap.setColumns("position.lon", col(t, at.map((p) => p[1])));
  // The car counts on from the lap before.
  lap.setColumns("timing.distance", col(t, place.map((m) => m + 800)));
  near(lap.extent("distance"), 850, 1);
  lap.alignTo(reference.ruler());
  near(lap.xOfT(105_000, "distance"), 0, 0.1);
  near(lap.xOfT(out + 10_000, "distance"), 350, 1);
  near(lap.extent("distance"), 1000, 1);
  assert.equal(lap.delta(reference, "distance"), null);
});

test("a lap that ends in the pits keeps the length of the whole lap for its sections", () => {
  const reference = finished(1, 0, 20);
  const lap = new LapData("s", { ...info(2, 0, 45_000), kind: "in", time_s: null });
  const t = Array.from({ length: 901 }, (_, i) => i * STEP_MS);
  lap.setColumns("timing.distance", col(t, t.map((ms) => ms / 50)));
  near(lap.extent("distance"), 900, 0.1);
  near(lap.length(reference), 1000, 0.1);
});

test("the lap fills in by place, with its time against the reference", () => {
  const car = new Car();
  car.live.setReference(finished(1, 0, 20));
  car.drive(500, { speed: 25, scale: 1.02 });
  assert.equal(car.live.phase, "lap");
  near(car.live.x, 500, 1);
  near(car.live.extent, 1000, 1);
  assert.ok(worst(car.live.series("car.rpm")!) < 1);
  // 20 s at 25 m/s against 25 s at 20 m/s.
  near(car.live.series("lap.delta")!.valueAt(500), -5, 0.1);
});

test("the line starts a new lap and keeps the last one", () => {
  const car = new Car();
  car.live.setReference(finished(1, 0));
  car.drive(1300);
  near(car.live.x, 300, 1);
  assert.equal(car.live.start, car.lapStart);
  near(car.live.previous!.x, 1000, 2);
  assert.ok(worst(car.live.series("car.rpm")!) < 1);
  near(car.live.series("lap.delta")!.valueAt(300), 0, 0.06);
});

test("the pits hide the comparison until the next crossing of the line", () => {
  const car = new Car();
  car.live.setReference(finished(1, 0));
  car.drive(950);
  assert.ok(car.live.comparing);
  car.pit(1);
  // A pit lane that bypasses the line, so the lap goes on through it.
  car.drive(100, { speed: 10, off: 30, crosses: false });
  car.stop(120, 30);
  assert.equal(car.live.phase, "pit");
  assert.equal(car.live.comparing, false);
  assert.equal(car.live.series("lap.delta"), null);
  near(car.live.x, 950, 1); // the lap as far as the pit entry stays
  car.pit(0);
  car.drive(100, { crosses: false });
  assert.equal(car.live.phase, "out");
  // Drawn where it is on the track, not two laps out.
  near(car.live.x, 150, 1);
  assert.ok(worst(car.live.series("car.rpm")!) < 1);
  assert.equal(car.live.comparing, false);
  car.drive(1000);
  assert.equal(car.live.phase, "lap");
  assert.ok(car.live.comparing);
  assert.equal(car.live.previous, null); // an out lap is no lap to leave behind
});

test("a pit lane that crosses the line starts its lap in the pits", () => {
  const car = new Car();
  car.live.setReference(finished(1, 0));
  car.drive(950);
  car.pit(1);
  car.drive(100, { off: 30 });
  assert.equal(car.live.phase, "pit");
  assert.equal(car.live.start, car.lapStart);
  car.pit(0);
  car.drive(100);
  assert.equal(car.live.phase, "out");
});

test("a long stop is not kept", () => {
  const car = new Car();
  car.drive(200);
  car.live.fill(car.live.missing(0)!, {});
  car.pit(1);
  for (let i = 0; i < 20; i++) car.stop(60);
  assert.ok(car.live.samples("car.rpm")!.t.length < 4_000);
  car.pit(0);
  car.drive(100);
  assert.equal(car.live.phase, "out");
});

test("joining part-way asks for the start of the lap, and draws it", () => {
  const car = new Car();
  car.live.setReference(finished(1, 0));
  const whole = new Car();
  // The same drive twice: once all heard, once from part-way.
  whole.drive(600);
  car.drive(400, { heard: false });
  car.drive(200);
  near(car.live.x, 600, 1); // found on the track at once
  const missing = car.live.missing(0)!;
  assert.equal(missing.from, car.lapStart);
  assert.ok(missing.names.includes("car.rpm") && missing.names.includes("lap.in_pit"));
  const found = Object.fromEntries(missing.names.map((name) => [name, whole.live.samples(name)!]));
  car.live.fill(missing, found);
  assert.equal(car.live.missing(0), null);
  near(car.live.series("car.rpm")!.valueAt(100), 100, 1);
  near(car.live.series("car.rpm")!.valueAt(599), 599, 1);
  near(car.live.series("lap.delta")!.valueAt(100), 0, 0.06);
});

test("joining in the pits, or on the out lap, shows no comparison", () => {
  const car = new Car();
  car.live.setReference(finished(1, 0));
  car.drive(300, { heard: false });
  car.drive(100);
  const missing = car.live.missing(0)!;
  // Out of the pits since the lap began, a hundred metres before joining.
  const t = car.lapStart + 10_000;
  car.live.fill(missing, { "lap.in_pit": { t: [car.lapStart - 5_000, t], v: [1, 0] } });
  assert.equal(car.live.phase, "out");
});

test("joining at the end of a long stop keeps what follows the pit exit", () => {
  const car = new Car();
  car.live.setReference(finished(1, 0));
  const began = car.lapStart;
  car.drive(900, { heard: false });
  const entry = car.t;
  car.t += 40 * 60_000;
  // Heard from here, and the history comes only after the car has left.
  car.stop(150, 30);
  car.pit(0);
  car.place = 100;
  car.drive(200, { crosses: false });
  const missing = car.live.missing(30_000)!;
  assert.ok(missing.names.includes("lap.in_pit"));
  car.live.fill(missing, { "lap.in_pit": { t: [began - 5_000, entry], v: [0, 1] } });
  assert.equal(car.live.phase, "out");
  near(car.live.x, 300, 1);
  near(car.live.series("car.rpm")!.valueAt(120), 120, 1);
});

test("a channel added part-way is asked for alone, and a silent one after a while", () => {
  const car = new Car();
  car.drive(300);
  car.live.fill(car.live.missing(0)!, {});
  car.live.want(["car.rpm", "lap.sector", "car.gear"]);
  car.drive(20);
  assert.equal(car.live.missing(5_000), null);
  car.drive(100);
  const missing = car.live.missing(5_000)!;
  assert.deepEqual(missing.names, ["car.gear"]);
  car.live.fill(missing, { "car.gear": { t: [car.lapStart + 5_000], v: [3] } });
  near(car.live.series("car.gear")!.valueAt(110), 3, 0);
  assert.ok(worst(car.live.series("car.rpm")!) < 1);
});

test("a silence is left blank, and the lap goes on after it", () => {
  const car = new Car();
  car.live.setReference(finished(1, 0));
  car.drive(200);
  car.drive(200, { heard: false });
  car.drive(200);
  near(car.live.x, 600, 1);
  assert.ok(Number.isNaN(car.live.series("car.rpm")!.valueAt(300)));
  near(car.live.series("car.rpm")!.valueAt(500), 500, 1);
});

test("a line crossed in a silence starts the lap, and asks for its start", () => {
  const car = new Car();
  car.live.setReference(finished(1, 0));
  car.drive(900);
  car.live.fill(car.live.missing(0)!, {});
  car.drive(300, { heard: false });
  car.drive(100);
  assert.equal(car.live.start, car.lapStart);
  near(car.live.x, 300, 1);
  assert.equal(car.live.missing(0)!.from, car.lapStart);
});

test("the car's own distance starting again part-way does not move the lap", () => {
  const car = new Car();
  car.live.setReference(finished(1, 0));
  car.drive(400);
  car.drive(100, { heard: false });
  car.metres = 0;
  car.drive(200);
  assert.equal(car.live.phase, "lap");
  near(car.live.x, 700, 1);
  near(car.live.series("lap.delta")!.valueAt(700), 0, 0.06);
});

test("timing that begins at another line is a part lap, with no comparison", () => {
  const car = new Car();
  car.live.setReference(finished(1, 0));
  car.place = 500;
  car.drive(200);
  assert.equal(car.live.phase, "part");
  assert.equal(car.live.comparing, false);
  near(car.live.x, 700, 1);
  car.drive(500);
  assert.equal(car.live.phase, "lap");
  assert.ok(car.live.comparing);
});

test("a part lap is not left behind as the lap before, with or without a reference", () => {
  const car = new Car();
  car.place = 500;
  car.drive(600);
  assert.equal(car.live.previous, null);
  car.drive(1000);
  near(car.live.previous!.x, 1000, 2);
});

test("a reference lap that arrives or changes part-way moves what is drawn onto it", () => {
  const car = new Car();
  car.drive(500, { scale: 1.02 });
  near(car.live.x, 510, 1); // the car's own distance, with nothing to place it on
  assert.equal(car.live.series("lap.delta"), null);
  car.live.setReference(finished(1, 0, 20));
  near(car.live.x, 500, 1);
  near(car.live.series("lap.delta")!.valueAt(500), 0, 0.06);
  car.live.setReference(finished(2, 0, 25));
  near(car.live.series("lap.delta")!.valueAt(500), 5, 0.1);
  car.live.setReference(null);
  near(car.live.x, 510, 1);
});

test("a held value is in force from the line", () => {
  const car = new Car();
  car.live.take("lap.sector", car.t, 3);
  car.drive(1100);
  near(car.live.series("lap.sector")!.valueAt(50), 3, 0);
});

test("a seek forgets the lap", () => {
  const car = new Car();
  car.drive(1300);
  car.live.clear();
  assert.equal(car.live.phase, "waiting");
  assert.equal(car.live.previous, null);
  assert.equal(car.live.missing(0), null);
  car.drive(100);
  assert.equal(car.live.phase, "lap");
});

test("a line needs somewhere to go", () => {
  assert.equal(Ruler.of([0, 1], [LAT0, LAT0], [0, 1], [116, 116], () => 0), null);
});
