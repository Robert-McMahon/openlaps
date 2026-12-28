// One finished lap: its samples, their place on a lap axis, and its time
// against a reference lap.

import { interpolate, Placer, Ruler } from "./align.ts";
import type { LapLine } from "./sections.ts";
import { EMPTY, lowerBound, Series, upperBound, type Columns } from "./series.ts";

export interface LapInfo {
  lap: number;
  start_ms: number;
  end_ms: number;
  /** When the car left the pits, in a lap that starts at the pit entry. */
  out_ms?: number | null;
  time_s: number | null;
  kind: string;
  clean: boolean;
  driver: string | null;
  stint: number | null;
}

export type Axis = "distance" | "time";

export const DISTANCE_CHANNEL = "timing.distance";
export const LAT_CHANNEL = "position.lat";
export const LON_CHANNEL = "position.lon";
/**
 * Time gained or lost against the reference lap, in seconds: how much later
 * (positive) or earlier (negative) the lap reached each place on the track.
 * Worked out in the page; it exists only where a lap is shown against a
 * reference lap.
 */
export const DELTA_CHANNEL = "lap.delta";
/**
 * One lap's samples, and their place on a lap axis.
 *
 * Samples are held against capture time, as fetched. A channel is put on the
 * axis on demand: time into the lap is a subtraction, distance is read off
 * the lap's own `timing.distance` at each sample's time. Changing the axis
 * therefore fetches nothing.
 */
export class LapData {
  readonly raw = new Map<string, Columns>();
  readonly pending = new Set<string>();
  private readonly mapped = new Map<string, Series>();
  // The lap's place at each time: its own distance, or its place on a reference lap.
  private distT: Float64Array = EMPTY;
  private distD: Float64Array = EMPTY;
  // Its own distance, as the car added it up.
  private rawT: Float64Array = EMPTY;
  private rawD: Float64Array = EMPTY;
  /** Counts arrivals of the lap's distance, so what is built on it can tell. */
  distVersion = 0;

  readonly session: string;
  readonly info: LapInfo;
  /** The reference lap whose line places this one, or null for its own distance. */
  private aligned: { to: Ruler; source: unknown } | null = null;
  /** The first place the lap was on the track, for a lap that starts in the pits. */
  private found = 0;
  private ownRuler: { source: unknown; ruler: Ruler | null } | null = null;

  constructor(session: string, info: LapInfo) {
    this.session = session;
    this.info = info;
  }

  /** The lap's own line, for placing other laps on it; null until its position is here. */
  ruler(): Ruler | null {
    const lat = this.raw.get(LAT_CHANNEL);
    const lon = this.raw.get(LON_CHANNEL);
    if (!lat || !lon || this.rawT.length < 2) return null;
    if (this.ownRuler?.source !== lat) {
      const at = (t: number) => interpolate(this.rawT, this.rawD, this.rawT.length, t);
      this.ownRuler = { source: lat, ruler: Ruler.of(lat.t, lat.avg, lon.t, lon.avg, at) };
    }
    return this.ownRuler!.ruler;
  }

  /**
   * Put this lap on another's distance by where the car was, or back on its
   * own with null. The car's distance is added up from its movement, and two
   * laps of it disagree by several metres at the same place on the track.
   */
  alignTo(ruler: Ruler | null): void {
    const lat = this.raw.get(LAT_CHANNEL);
    const lon = this.raw.get(LON_CHANNEL);
    if (!ruler || !lat || !lon || this.rawT.length < 2) {
      if (!this.aligned) return;
      this.aligned = null;
      this.useDistance(this.rawT, this.rawD);
      return;
    }
    if (this.aligned?.to === ruler && this.aligned.source === lat) return;
    this.aligned = { to: ruler, source: lat };
    const placer = new Placer(ruler);
    // A lap that starts in the pits is at the line until it leaves them, and
    // is then looked for.
    const out = this.info.out_ms ?? null;
    if (out === null) placer.startAtLine();
    else placer.seek();
    this.found = out === null ? 0 : Infinity;
    const t = new Float64Array(lat.t.length);
    const x = new Float64Array(lat.t.length);
    let n = 0;
    for (let i = 0; i < lat.t.length; i++) {
      if (lat.t[i] < this.rawT[0]) continue;
      const metres = interpolate(this.rawT, this.rawD, this.rawT.length, lat.t[i]);
      const place =
        out !== null && lat.t[i] < out
          ? NaN
          : placer.place(lat.avg[i], interpolate(lon.t, lon.avg, lon.t.length, lat.t[i]), metres);
      if (place < this.found) this.found = place;
      t[n] = lat.t[i];
      x[n] = Number.isNaN(place) ? 0 : place;
      n++;
    }
    if (n < 2) this.useDistance(this.rawT, this.rawD);
    else this.useDistance(t.slice(0, n), x.slice(0, n));
  }

  private useDistance(t: Float64Array, d: Float64Array): void {
    this.distT = t;
    this.distD = d;
    this.mapped.clear();
    this.distVersion++;
  }

  setColumns(name: string, columns: Columns): void {
    this.raw.set(name, columns);
    this.pending.delete(name);
    if (name !== DISTANCE_CHANNEL) return;
    // The first samples can still carry the previous lap's distance: start
    // at the reset. After that, distance never runs backwards.
    const n = columns.t.length;
    let first = 0;
    for (let i = 1; i < Math.min(n, 50); i++) if (columns.avg[i] < columns.avg[first]) first = i;
    this.rawT = columns.t.slice(first);
    this.rawD = columns.avg.slice(first);
    const out = this.info.out_ms ?? null;
    if (out !== null) {
      // The distance counts on from the lap before, or starts again with the
      // car's computer: only what follows the pit exit is of this lap.
      const from = lowerBound(columns.t, n, out);
      const base = from < n ? columns.avg[from] : 0;
      this.rawT = Float64Array.of(this.info.start_ms, ...columns.t.slice(from));
      this.rawD = Float64Array.of(0, ...columns.avg.slice(from).map((metres) => metres - base));
    }
    for (let i = 1; i < this.rawD.length; i++) {
      if (this.rawD[i] < this.rawD[i - 1]) this.rawD[i] = this.rawD[i - 1];
    }
    this.aligned = null;
    this.useDistance(this.rawT, this.rawD);
  }

  /**
   * This lap's time against `reference` at each place both laps reached, on
   * the given axis of this lap.
   */
  delta(reference: LapData, axis: Axis): Series | null {
    if (!this.ready("distance") || !reference.ready("distance")) return null;
    // Most of a lap that starts in the pits is the stop.
    if (this.info.out_ms || reference.info.out_ms) return null;
    const shared = Math.min(this.extent("distance"), reference.extent("distance"));
    const n = upperBound(this.distD, this.distD.length, shared);
    const x = new Float64Array(n);
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const elapsed = this.distT[i] - this.info.start_ms;
      const theirs = reference.tOfX(this.distD[i], "distance") - reference.info.start_ms;
      x[i] = axis === "distance" ? this.distD[i] : elapsed;
      v[i] = (elapsed - theirs) / 1000;
    }
    const s = new Series(DELTA_CHANNEL, "s");
    s.histT = x;
    s.histAvg = s.histMin = s.histMax = v;
    return s;
  }

  /** Whether the lap can be drawn on this axis yet. */
  ready(axis: Axis): boolean {
    return axis === "time" || this.distT.length > 1;
  }

  /** The length of the lap on this axis: metres, or milliseconds. */
  extent(axis: Axis): number {
    if (axis === "time") return this.info.end_ms - this.info.start_ms;
    return this.distD.length > 0 ? this.distD[this.distD.length - 1] : 0;
  }

  /** The length of the whole lap in metres, where the lap may have ended or begun in the pits. */
  length(frame: LapData | null): number {
    if (this.aligned) return this.aligned.to.length;
    const whole = this.info.kind === "flying" || !frame ? this : frame;
    return whole.extent("distance");
  }

  xOfT(t: number, axis: Axis): number {
    if (axis === "time") return t - this.info.start_ms;
    const n = this.distT.length;
    if (n === 0) return NaN;
    const i = upperBound(this.distT, n, t);
    if (i === 0) return this.distD[0];
    if (i === n) return this.distD[n - 1];
    const t0 = this.distT[i - 1];
    const fraction = (t - t0) / (this.distT[i] - t0);
    return this.distD[i - 1] + fraction * (this.distD[i] - this.distD[i - 1]);
  }

  tOfX(x: number, axis: Axis): number {
    if (axis === "time") return x + this.info.start_ms;
    const n = this.distD.length;
    if (n === 0) return NaN;
    const i = lowerBound(this.distD, n, x);
    if (i === 0) return this.distT[0];
    if (i === n) return this.distT[n - 1];
    const d0 = this.distD[i - 1];
    const step = this.distD[i] - d0;
    return this.distT[i - 1] + (step > 0 ? (x - d0) / step : 0) * (this.distT[i] - this.distT[i - 1]);
  }

  /** A channel on the axis, or null until its samples and the axis are here. */
  series(name: string, axis: Axis, units: string): Series | null {
    const key = `${axis}|${name}`;
    let s = this.mapped.get(key);
    if (s) return s;
    const columns = this.raw.get(name);
    if (!columns || !this.ready(axis)) return null;
    s = new Series(name, units);
    const x = new Float64Array(columns.t.length);
    for (let i = 0; i < x.length; i++) x[i] = this.xOfT(columns.t[i], axis);
    s.histT = x;
    s.histAvg = columns.avg;
    s.histMin = columns.min;
    s.histMax = columns.max;
    this.mapped.set(key, s);
    return s;
  }

  /** The value in force at capture time `t`, straight from the samples. */
  valueAtT(name: string, t: number): number {
    const columns = this.raw.get(name);
    if (!columns) return NaN;
    const i = upperBound(columns.t, columns.t.length, t) - 1;
    return i >= 0 ? columns.avg[i] : NaN;
  }

  /** The lowest value between two capture times, or NaN when there is none. */
  lowest(name: string, from: number, to: number): number {
    const columns = this.raw.get(name);
    if (!columns) return NaN;
    let low = Infinity;
    // From the sample in force at `from`, so a short stretch is never empty.
    for (let i = Math.max(upperBound(columns.t, columns.t.length, from) - 1, 0); i < columns.t.length; i++) {
      if (columns.t[i] > to) break;
      if (columns.min[i] < low) low = columns.min[i];
    }
    return Number.isFinite(low) ? low : NaN;
  }

  /** The lap as the corner table reads it, or null until distance and speed are here. */
  line(speed: string, frame: LapData | null): LapLine | null {
    if (!this.ready("distance") || !this.raw.has(speed)) return null;
    return {
      extent: this.length(frame),
      from: this.aligned ? this.found : 0,
      to: this.extent("distance"),
      timeAt: (metres) => this.tOfX(metres, "distance"),
      speedAt: (ms) => this.valueAtT(speed, ms),
      slowest: (from, to) => this.lowest(speed, from, to),
    };
  }
}
