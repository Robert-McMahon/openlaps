// The page's data: per-channel samples, the shared view and the clock.
//
// A worksheet shows one of three kinds of view. "live" follows the car (or a
// replay) on a time axis. "range" is a fixed stretch of time. "lap" is one
// lap, with an optional reference lap, on an axis of distance or of time
// into the lap. Every panel reads the same view and the same crosshair.
//
// A channel's samples come from two places. `hist` is what the database
// returned for the current view, already reduced to about a bucket per
// pixel. `tail` is every sample the feed has delivered since, at full rate.
// The two never overlap: a history answer trims the tail to what follows it.

import { ratio, type Points, type Ratio } from "./calc";
import type { Limits } from "./limits";
import { pieces, type LapLine, type Section } from "./sections";
import { toValues } from "./values";

export interface ChannelInfo {
  name: string;
  units: string;
  limits?: Limits;
  /** Sent when it changes, not at a rate: its value stands until the next. */
  held?: boolean;
  format?: "lap_time";
  /** Worked out in the page from other channels, not sent by the car. */
  ratio?: Ratio;
}

export interface Info {
  vehicle: string;
  stream_last_ms: number | null;
  server_ms: number;
  replay_rates: number[];
  camera_url: string;
  session_control_url: string;
  alerts_url: string;
}

export interface LapInfo {
  lap: number;
  start_ms: number;
  end_ms: number;
  time_s: number | null;
  kind: string;
  clean: boolean;
  driver: string | null;
  stint: number | null;
}

export type Kind = "live" | "range" | "lap";
export type Axis = "distance" | "time";

export const DISTANCE_CHANNEL = "timing.distance";
export const LAT_CHANNEL = "position.lat";
export const LON_CHANNEL = "position.lon";
/**
 * Time gained or lost against the reference lap, in seconds: how much later
 * (positive) or earlier (negative) the lap reached each place on the track.
 * Worked out in the page from the two laps' distances; it exists only in a
 * lap view with a reference lap.
 */
export const DELTA_CHANNEL = "lap.delta";
export const SPEED_CHANNEL = "position.speed";

/** A track section, or the part of one on either side of the start line, on the lap axis. */
export interface Stretch {
  name: string;
  kind: "corner" | "straight";
  from: number;
  to: number;
}
const LAP_BASE_CHANNELS = [DISTANCE_CHANNEL, LAT_CHANNEL, LON_CHANNEL];
// The history endpoint takes at most 32 channels in one request.
const LAP_FETCH_CHANNELS = 24;

const TAIL_START_CAPACITY = 4096;
const TAIL_MAX = 240_000;
/** The history note while the database does not answer. */
export const HISTORY_UNAVAILABLE = "history unavailable";
const EMPTY = new Float64Array(0);

/** How long a value is held when nothing newer arrives, in ms. */
export const HOLD_MS = 30_000;

export class Series {
  histT = EMPTY;
  histAvg = EMPTY;
  histMin = EMPTY;
  histMax = EMPTY;
  bucketMs = 0;
  tailT = new Float64Array(TAIL_START_CAPACITY);
  tailV = new Float64Array(TAIL_START_CAPACITY);
  tailN = 0;
  /** How long a value stands when nothing newer arrives, in ms. */
  holdMs = HOLD_MS;

  constructor(
    readonly name: string,
    readonly units: string,
  ) {}

  append(t: number, v: number): void {
    if (this.tailN === this.tailT.length) {
      if (this.tailN >= TAIL_MAX) {
        // Drop the oldest quarter; history covers it on the next fetch.
        const drop = TAIL_MAX >> 2;
        this.tailT.copyWithin(0, drop, this.tailN);
        this.tailV.copyWithin(0, drop, this.tailN);
        this.tailN -= drop;
      } else {
        const size = Math.min(this.tailT.length * 2, TAIL_MAX);
        const t2 = new Float64Array(size);
        const v2 = new Float64Array(size);
        t2.set(this.tailT);
        v2.set(this.tailV);
        this.tailT = t2;
        this.tailV = v2;
      }
    }
    this.tailT[this.tailN] = t;
    this.tailV[this.tailN] = v;
    this.tailN++;
  }

  trimTailBefore(t: number): void {
    const cut = lowerBound(this.tailT, this.tailN, t);
    if (cut > 0) {
      this.tailT.copyWithin(0, cut, this.tailN);
      this.tailV.copyWithin(0, cut, this.tailN);
      this.tailN -= cut;
    }
  }

  clear(): void {
    this.histT = this.histAvg = this.histMin = this.histMax = EMPTY;
    this.bucketMs = 0;
    this.tailN = 0;
  }

  /** History points count only up to where the tail takes over. */
  histEnd(): number {
    const tailStart = this.tailN > 0 ? this.tailT[0] : Infinity;
    return lowerBound(this.histT, this.histT.length, tailStart);
  }

  /** Visit points in time order from the last one at or before `from` up to `to`. */
  forRange(from: number, to: number, visit: (t: number, lo: number, hi: number, v: number) => void): void {
    const hEnd = this.histEnd();
    let i = lowerBound(this.histT, hEnd, from);
    let j = lowerBound(this.tailT, this.tailN, from);
    // One carry-in point: the newest before `from`, from whichever holds it.
    // While a chart follows the car, history can end well before `from`;
    // its last point is then not the one in force there.
    if (j > 0 && (i === 0 || this.histT[i - 1] < this.tailT[j - 1])) j--;
    else if (i > 0) i--;
    for (; i < hEnd && this.histT[i] <= to; i++) {
      visit(this.histT[i], this.histMin[i], this.histMax[i], this.histAvg[i]);
    }
    for (; j < this.tailN && this.tailT[j] <= to; j++) {
      const v = this.tailV[j];
      visit(this.tailT[j], v, v, v);
    }
  }

  /** The value in force at `t`, or NaN when nothing recent enough exists. */
  valueAt(t: number): number {
    let at = NaN;
    let value = NaN;
    const j = upperBound(this.tailT, this.tailN, t) - 1;
    if (j >= 0) {
      at = this.tailT[j];
      value = this.tailV[j];
    } else {
      const i = upperBound(this.histT, this.histEnd(), t) - 1;
      if (i >= 0) {
        at = this.histT[i];
        value = this.histAvg[i];
      }
    }
    return t - at <= Math.max(this.holdMs, 3 * this.bucketMs) ? value : NaN;
  }
}

interface Columns {
  t: Float64Array<ArrayBuffer>;
  avg: Float64Array<ArrayBuffer>;
  min: Float64Array<ArrayBuffer>;
  max: Float64Array<ArrayBuffer>;
}

interface Body {
  t: number[];
  avg: (number | null)[];
  min?: (number | null)[];
  max?: (number | null)[];
}

function toColumns(body: Body, n = body.t.length): Columns {
  const avg = toValues(body.avg.slice(0, n));
  return {
    t: Float64Array.from(body.t.slice(0, n)),
    avg,
    // Raw samples come without a spread: the minimum and maximum are the value.
    min: body.min ? toValues(body.min.slice(0, n)) : avg,
    max: body.max ? toValues(body.max.slice(0, n)) : avg,
  };
}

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
  private distT = EMPTY;
  private distD = EMPTY;
  /** Counts arrivals of the lap's distance, so what is built on it can tell. */
  distVersion = 0;

  constructor(
    readonly session: string,
    readonly info: LapInfo,
  ) {}

  setColumns(name: string, columns: Columns): void {
    this.raw.set(name, columns);
    this.pending.delete(name);
    if (name !== DISTANCE_CHANNEL) return;
    // The first samples can still carry the previous lap's distance: start
    // at the reset. After that, distance never runs backwards.
    const n = columns.t.length;
    let first = 0;
    for (let i = 1; i < Math.min(n, 50); i++) if (columns.avg[i] < columns.avg[first]) first = i;
    this.distT = columns.t.slice(first);
    this.distD = columns.avg.slice(first);
    for (let i = 1; i < this.distD.length; i++) {
      if (this.distD[i] < this.distD[i - 1]) this.distD[i] = this.distD[i - 1];
    }
    this.mapped.clear();
    this.distVersion++;
  }

  /**
   * This lap's time against `reference` at each place both laps reached, on
   * the given axis of this lap.
   */
  delta(reference: LapData, axis: Axis): Series | null {
    if (!this.ready("distance") || !reference.ready("distance")) return null;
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
  line(speed: string): LapLine | null {
    if (!this.ready("distance") || !this.raw.has(speed)) return null;
    return {
      extent: this.extent("distance"),
      timeAt: (metres) => this.tOfX(metres, "distance"),
      speedAt: (ms) => this.valueAtT(speed, ms),
      slowest: (from, to) => this.lowest(speed, from, to),
    };
  }
}

function lowerBound(a: Float64Array, n: number, x: number): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(a: Float64Array, n: number, x: number): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export type Mode = "live" | "replay" | "paused";

export const MIN_SPAN_MS = 2_000;
const MIN_SPAN_LAP = { distance: 20, time: 1_000 };
export const MAX_SPAN_MS = 48 * 3600_000;
const HISTORY_POINTS = 1600;
const HISTORY_MARGIN = 0.25;
// The database trails the feed by its ingest cadence; newer buckets than
// this are left to the tail.
const LIVE_SETTLE_MS = 3_000;
const CALC_REFRESH_MS = 250;

interface Fetched {
  key: string;
  from: number;
  to: number;
  span: number;
  at: number;
  follow: boolean;
  count: number;
}

export class Store {
  readonly series = new Map<string, Series>();
  private readonly refs = new Map<string, number>();
  readonly units = new Map<string, string>();
  readonly limits = new Map<string, Limits>();
  readonly held = new Set<string>();
  readonly ratios = new Map<string, Ratio>();
  private calcAt = 0;
  private readonly calcSeen = new Map<string, string>();
  readonly lapTimes = new Set<string>();
  channels: ChannelInfo[] = [];

  span = 60_000;
  follow = true;
  end = 0;
  cursor: number | null = null;

  kind: Kind = "live";
  axis: Axis = "distance";
  /** The lap shown and its reference, in a "lap" view. */
  laps: [LapData | null, LapData | null] = [null, null];
  private fitWanted = false;
  private deltaHeld: { key: string; series: Series | null } | null = null;
  /** The named sections of the track the lap shown was driven on. */
  sections: Section[] = [];
  private stretchesHeld: { key: string; sections: Section[]; stretches: Stretch[] } | null = null;

  mode: Mode = "live";
  rate = 1;
  /** Bumped whenever the samples held stop being valid (a seek, a mode change). */
  epoch = 0;
  private serverOffset = 0;
  private lastSampleT = 0;
  private lastSampleAt = 0;
  private replayFrom = 0;
  private shown = 0;

  samplesTotal = 0;
  historyNote = "";
  onChannelsChanged: () => void = () => {};

  private fetched: Fetched | null = null;
  private fetching = false;
  private lastFetchStart = 0;
  private followFetches = 0;

  setInfo(info: Info, channels: ChannelInfo[]): void {
    this.serverOffset = info.server_ms - Date.now();
    this.channels = [...channels, { name: DELTA_CHANNEL, units: "s" }];
    for (const c of this.channels) {
      this.units.set(c.name, c.units);
      if (c.limits) this.limits.set(c.name, c.limits);
      if (c.held) this.held.add(c.name);
      if (c.ratio) this.ratios.set(c.name, c.ratio);
      if (c.format === "lap_time") this.lapTimes.add(c.name);
    }
  }

  // ---- channels -----------------------------------------------------------

  acquire(name: string): Series {
    let s = this.series.get(name);
    if (!s) {
      s = new Series(name, this.units.get(name) ?? "");
      if (this.held.has(name)) s.holdMs = Infinity;
      this.series.set(name, s);
    }
    this.refs.set(name, (this.refs.get(name) ?? 0) + 1);
    if (this.refs.get(name) === 1) {
      // A calculated channel holds the channels it is worked out from.
      const rule = this.ratios.get(name);
      if (rule) {
        this.acquire(rule.of);
        this.acquire(rule.to);
      }
      this.onChannelsChanged();
    }
    return s;
  }

  release(name: string): void {
    const left = (this.refs.get(name) ?? 1) - 1;
    if (left > 0) {
      this.refs.set(name, left);
      return;
    }
    this.refs.delete(name);
    this.series.delete(name);
    this.calcSeen.delete(name);
    const rule = this.ratios.get(name);
    if (rule) {
      this.release(rule.of);
      this.release(rule.to);
    }
    this.onChannelsChanged();
  }

  /** The channels on screen that the pit holds samples for. */
  activeChannels(): string[] {
    return [...this.series.keys()].filter((name) => name !== DELTA_CHANNEL && !this.ratios.has(name)).sort();
  }

  /** Called every frame: bring the calculated channels on screen up to date. */
  private refreshCalculated(): void {
    const now = performance.now();
    if (now - this.calcAt < CALC_REFRESH_MS) return;
    this.calcAt = now;
    for (const [name, rule] of this.ratios) {
      const s = this.series.get(name);
      const of = this.series.get(rule.of);
      const to = this.series.get(rule.to);
      if (!s || !of || !to) continue;
      // Only when what it is worked out from has changed.
      const seen = [of, to].map((i) => `${i.histT.length}:${i.histT[0]}:${i.tailN}:${i.tailT[0]}`).join("|");
      if (this.calcSeen.get(name) === seen) continue;
      this.calcSeen.set(name, seen);
      const points = (input: Series): Points => {
        const out: Points = { t: [], v: [] };
        input.forRange(-Infinity, Infinity, (t, _lo, _hi, v) => {
          out.t.push(t);
          out.v.push(v);
        });
        return out;
      };
      // History that is already coarser than the rule is divided as it is.
      const over = Math.max(rule.over_ms, of.bucketMs, to.bucketMs);
      const made = ratio(points(of), points(to), rule, over);
      s.histT = Float64Array.from(made.t);
      s.histAvg = s.histMin = s.histMax = Float64Array.from(made.v);
      s.bucketMs = over;
      s.tailN = 0;
    }
  }

  /** A calculated channel for one lap, made once its channels are here. */
  private calculateLap(lap: LapData, name: string, rule: Ratio): void {
    if (lap.raw.has(name)) return;
    const of = lap.raw.get(rule.of);
    const to = lap.raw.get(rule.to);
    if (!of || !to) return;
    const points = (c: { t: Float64Array; avg: Float64Array }): Points => ({ t: [...c.t], v: [...c.avg] });
    const made = ratio(points(of), points(to), rule);
    lap.setColumns(name, toColumns({ t: made.t, avg: made.v }));
  }

  // ---- clock and view -----------------------------------------------------

  wallNow(): number {
    return Date.now() + this.serverOffset;
  }

  /** The time the right-hand edge of a following chart shows. */
  clock(): number {
    let now: number;
    if (this.kind !== "live") return this.wallNow();
    if (this.mode === "live") {
      now = this.wallNow();
    } else if (this.mode === "paused") {
      return this.shown;
    } else if (this.lastSampleT === 0) {
      now = this.replayFrom;
    } else {
      const since = Math.min(performance.now() - this.lastSampleAt, 300);
      now = this.lastSampleT + since * this.rate;
    }
    // Never step backwards by a frame's worth of jitter, only by a seek.
    if (now < this.shown && this.shown - now < 2_000 * this.rate) now = this.shown;
    this.shown = now;
    return now;
  }

  viewEnd(): number {
    return this.follow ? this.clock() : this.end;
  }

  /** The length of the lap shown, on the current axis; 0 while unknown. */
  lapExtent(): number {
    return this.laps[0]?.extent(this.axis) ?? 0;
  }

  zoom(factor: number, anchor: number): void {
    const end = this.viewEnd();
    const lap = this.kind === "lap";
    const least = lap ? MIN_SPAN_LAP[this.axis] : MIN_SPAN_MS;
    const most = lap ? Math.max(this.lapExtent(), least) : MAX_SPAN_MS;
    const span = Math.min(Math.max(this.span * factor, least), most);
    if (!this.follow) {
      // Keep the place under the pointer where it is.
      const fraction = (end - anchor) / this.span;
      this.end = anchor + fraction * span;
    }
    this.span = span;
    this.clampView();
  }

  pan(delta: number): void {
    const end = this.viewEnd() + delta;
    if (this.kind !== "live") {
      this.end = end;
      this.clampView();
      return;
    }
    const now = this.clock();
    if (end >= now) {
      this.follow = true;
    } else {
      this.follow = false;
      this.end = end;
    }
  }

  private clampView(): void {
    if (this.kind === "range") {
      this.end = Math.min(this.end, this.wallNow());
    } else if (this.kind === "lap") {
      const extent = this.lapExtent();
      if (extent <= 0) return;
      this.span = Math.min(this.span, extent);
      this.end = Math.min(Math.max(this.end, this.span), extent);
    }
  }

  /** Show the whole lap. */
  fit(): void {
    const extent = this.lapExtent();
    if (extent <= 0) {
      this.fitWanted = true;
      return;
    }
    this.fitWanted = false;
    this.span = extent;
    this.end = extent;
  }

  // ---- mode ---------------------------------------------------------------

  private reset(): void {
    for (const s of this.series.values()) s.clear();
    this.epoch++;
    this.fetched = null;
    this.historyNote = "";
    this.followFetches = 0;
    this.lastSampleT = 0;
    this.shown = 0;
    this.follow = true;
    this.cursor = null;
  }

  goLive(): void {
    this.kind = "live";
    this.mode = "live";
    this.rate = 1;
    this.reset();
  }

  /** A fixed stretch of time: no feed, history only. */
  showRange(from: number, to: number): void {
    this.kind = "range";
    this.mode = "live";
    this.rate = 1;
    this.reset();
    this.follow = false;
    this.span = Math.min(Math.max(to - from, MIN_SPAN_MS), MAX_SPAN_MS);
    this.end = to;
    this.clampView();
  }

  /** One lap, and optionally a reference lap, on a lap axis. */
  showLaps(session: string, lap: LapInfo | null, reference: LapInfo | null, axis: Axis): void {
    if (this.kind !== "lap") {
      this.kind = "lap";
      this.mode = "live";
      this.rate = 1;
      this.reset();
      this.follow = false;
      this.fitWanted = true;
    }
    const held = this.laps;
    const find = (info: LapInfo | null) =>
      info
        ? (held.find((l) => l && l.session === session && l.info.lap === info.lap) ?? new LapData(session, info))
        : null;
    const main = find(lap);
    if (main !== held[0]) this.fitWanted = true;
    this.laps = [main, find(reference)];
    this.axis = axis;
    this.cursor = null;
    if (this.fitWanted) this.fit();
  }

  /** Change the lap axis, keeping the same stretch of the lap in view. */
  setAxis(axis: Axis): void {
    if (axis === this.axis) return;
    const lap = this.laps[0];
    const from = this.axis;
    this.axis = axis;
    this.cursor = null;
    if (!lap || !lap.ready(from) || !lap.ready(axis) || this.fitWanted) {
      this.fit();
      return;
    }
    const start = lap.xOfT(lap.tOfX(this.end - this.span, from), axis);
    const end = lap.xOfT(lap.tOfX(this.end, from), axis);
    this.span = Math.max(end - start, MIN_SPAN_LAP[axis]);
    this.end = end;
    this.clampView();
  }

  /** A channel of the lap shown (0) or of the reference lap (1). */
  lapSeries(name: string, which: 0 | 1): Series | null {
    if (name === DELTA_CHANNEL) return which === 0 ? this.delta() : null;
    const rule = this.ratios.get(name);
    const lap = this.laps[which];
    if (rule && lap) this.calculateLap(lap, name, rule);
    return this.laps[which]?.series(name, this.axis, this.units.get(name) ?? "") ?? null;
  }

  /** The track's sections along the lap shown, on the current axis. */
  stretches(): Stretch[] {
    const lap = this.laps[0];
    if (this.kind !== "lap" || !lap || this.sections.length === 0 || !lap.ready("distance")) return [];
    const key = `${lap.session}|${lap.info.lap}|${lap.distVersion}|${this.axis}`;
    const held = this.stretchesHeld;
    if (held && held.key === key && held.sections === this.sections) return held.stretches;
    const extent = lap.extent("distance");
    const place = (metres: number) =>
      this.axis === "distance" ? metres : lap.xOfT(lap.tOfX(metres, "distance"), this.axis);
    const stretches: Stretch[] = [];
    for (const section of this.sections) {
      for (const [from, to] of pieces(section, extent)) {
        stretches.push({ name: section.name, kind: section.kind, from: place(from), to: place(to) });
      }
    }
    this.stretchesHeld = { key, sections: this.sections, stretches };
    return stretches;
  }

  /** Show one stretch of the lap, with a little of what is either side. */
  showStretch(from: number, to: number): void {
    if (this.kind !== "lap") return;
    const margin = (to - from) * 0.15;
    this.span = Math.max(to - from + 2 * margin, MIN_SPAN_LAP[this.axis]);
    this.end = to + margin;
    this.clampView();
  }

  private delta(): Series | null {
    const [lap, reference] = this.laps;
    if (!lap || !reference) return null;
    const key = `${lap.session}|${lap.info.lap}|${lap.distVersion}|${reference.info.lap}|${reference.distVersion}|${this.axis}`;
    if (this.deltaHeld?.key !== key) this.deltaHeld = { key, series: lap.delta(reference, this.axis) };
    return this.deltaHeld.series;
  }

  startReplay(fromMs: number, rate: number, keep = false): void {
    this.kind = "live";
    this.mode = "replay";
    this.rate = rate;
    this.replayFrom = fromMs;
    if (keep) {
      this.lastSampleT = fromMs;
      this.lastSampleAt = performance.now();
      this.shown = fromMs;
    } else {
      this.reset();
    }
  }

  pause(): void {
    this.shown = this.clock();
    this.mode = "paused";
  }

  // ---- samples ------------------------------------------------------------

  ingest(frame: Float64Array, names: string[]): void {
    let newest = 0;
    for (let i = 0; i + 2 < frame.length; i += 3) {
      const s = this.series.get(names[frame[i]]);
      const t = frame[i + 1];
      if (s) s.append(t, frame[i + 2]);
      if (t > newest) newest = t;
    }
    this.samplesTotal += frame.length / 3;
    if (newest > this.lastSampleT || this.mode !== "replay") {
      this.lastSampleT = Math.max(newest, this.lastSampleT);
      this.lastSampleAt = performance.now();
    }
  }

  // ---- history ------------------------------------------------------------

  /** Called every frame: fetch history when what is held no longer fits the view. */
  ensureHistory(): void {
    this.refreshCalculated();
    if (this.kind === "lap") {
      this.ensureLaps();
      return;
    }
    if (this.fetching || this.activeChannels().length === 0) return;
    const now = performance.now();
    if (now - this.lastFetchStart < 250) return;
    const key = `${this.epoch}|${this.activeChannels().join(",")}`;
    const end = this.viewEnd();
    const start = end - this.span;
    const f = this.fetched;
    let stale = !f || f.key !== key;
    if (f && !stale) {
      const ratio = this.span / f.span;
      stale =
        ratio > 1.25 ||
        ratio < 0.8 ||
        start < f.from ||
        this.follow !== f.follow ||
        (!this.follow && end > f.to + this.span * 0.02) ||
        // While following, the tail carries the view. Refetch soon after a
        // start, to close the gap the settle time left, and then each minute
        // to fold the tail back into history.
        (this.follow && now - f.at > (f.count <= 1 ? 5_000 : 60_000));
    }
    if (!stale) return;
    const settle = this.kind === "range" || this.mode === "live" ? LIVE_SETTLE_MS : 0;
    const newest = this.clock() - settle;
    const to = this.follow ? newest : Math.min(end + this.span * HISTORY_MARGIN, newest);
    const from = start - this.span * HISTORY_MARGIN;
    this.followFetches = this.follow && f && f.key === key ? this.followFetches + 1 : 1;
    void this.fetchHistory(key, from, to);
  }

  private async fetchHistory(key: string, from: number, to: number): Promise<void> {
    this.fetching = true;
    this.lastFetchStart = performance.now();
    const names = this.activeChannels();
    const span = this.span;
    const follow = this.follow;
    const epoch = this.epoch;
    try {
      const points = Math.round(HISTORY_POINTS * (1 + 2 * HISTORY_MARGIN));
      const query = `channels=${encodeURIComponent(names.join(","))}&from=${from}&to=${to}&points=${points}`;
      const response = await fetch(`/api/history?${query}`);
      if (!response.ok) throw new Error(`history ${response.status}`);
      const body = await response.json();
      if (epoch !== this.epoch) return;
      const bucket: number = body.bucket_ms;
      // A bucket the range ends inside is incomplete; the tail has it.
      const boundary = bucket > 0 ? Math.floor(to / bucket) * bucket : to;
      for (const name of names) {
        const s = this.series.get(name);
        const columns = body.series[name];
        if (!s || !columns) continue;
        let n = columns.t.length;
        while (n > 0 && columns.t[n - 1] >= boundary) n--;
        const kept = toColumns(columns, n);
        s.histT = kept.t;
        s.histAvg = kept.avg;
        s.histMin = kept.min;
        s.histMax = kept.max;
        s.bucketMs = bucket;
        s.trimTailBefore(boundary);
      }
      this.fetched = { key, from, to, span, at: performance.now(), follow, count: this.followFetches };
      this.historyNote = `${body.source}${bucket ? ` ${formatBucket(bucket)}` : ""}`;
    } catch (error) {
      this.historyNote = HISTORY_UNAVAILABLE;
      // Do not hammer a database that is down.
      this.lastFetchStart = performance.now() + 3_000;
      console.warn(error);
    } finally {
      this.fetching = false;
    }
  }

  // ---- laps ---------------------------------------------------------------

  /** Called every frame in a lap view: fetch what the laps shown still lack. */
  private ensureLaps(): void {
    for (const lap of this.laps) {
      if (!lap || lap.pending.size > 0) continue;
      const missing = [...LAP_BASE_CHANNELS, ...this.activeChannels()].filter((name) => !lap.raw.has(name));
      if (missing.length > 0) void this.fetchLap(lap, [...new Set(missing)].slice(0, LAP_FETCH_CHANNELS));
    }
    if (this.fitWanted) this.fit();
  }

  private async fetchLap(lap: LapData, names: string[]): Promise<void> {
    for (const name of names) lap.pending.add(name);
    try {
      const { start_ms, end_ms } = lap.info;
      const query = `channels=${encodeURIComponent(names.join(","))}&from=${start_ms}&to=${end_ms}&detail=1`;
      const response = await fetch(`/api/history?${query}`);
      if (!response.ok) throw new Error(`history ${response.status}`);
      const body = await response.json();
      for (const name of names) lap.setColumns(name, toColumns(body.series[name] ?? { t: [], avg: [] }));
      const bucket: number = body.bucket_ms;
      if (lap === this.laps[0]) this.historyNote = bucket ? `lap in ${formatBucket(bucket)} buckets` : "every sample";
    } catch (error) {
      this.historyNote = HISTORY_UNAVAILABLE;
      console.warn(error);
      // Ask again, but not on every frame.
      setTimeout(() => {
        for (const name of names) lap.pending.delete(name);
      }, 3_000);
    }
  }
}

function formatBucket(ms: number): string {
  if (ms >= 60_000) return `${ms / 60_000} min`;
  if (ms >= 1_000) return `${ms / 1_000} s`;
  return `${ms} ms`;
}
