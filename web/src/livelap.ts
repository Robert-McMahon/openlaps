// The lap being driven, built from the feed as it arrives.
//
// The car sends how long the current lap has taken (`timing.lap_elapsed`)
// with every position. A sample's time less that is when the lap began, so a
// jump in it is the start/finish line, whatever the lap number or the car's
// lap distance do. That also says how far back to read history for a lap
// joined part-way.
//
// Samples are held against time and put on the lap's distance once the
// position at their time is known: channels arrive in separate batches. A
// change of reference lap puts them all on the new line.

import { interpolate, metresBetween, Placer } from "./align.ts";
import { DELTA_CHANNEL, DISTANCE_CHANNEL, LAT_CHANNEL, LON_CHANNEL, type LapData } from "./lapdata.ts";
import { Series } from "./series.ts";

export const ELAPSED_CHANNEL = "timing.lap_elapsed";
export const IN_PIT_CHANNEL = "lap.in_pit";
/** What the feed has to carry for the lap in progress to be followed. */
export const LIVE_LAP_CHANNELS = [ELAPSED_CHANNEL, DISTANCE_CHANNEL, LAT_CHANNEL, LON_CHANNEL, IN_PIT_CHANNEL];
const POSITION = [DISTANCE_CHANNEL, LAT_CHANNEL, LON_CHANNEL];

/** A change in when the lap began that is a new lap, and not timing jitter. */
const NEW_LAP_MS = 1_500;
/** A lap first seen this soon after it began is seen from the line. */
const AT_LINE_MS = 1_000;
/** A lap seen from the line starts within this of the reference lap's start. */
const NEAR_LINE_M = 60;
/** A silence longer than this is left blank. */
const GAP_MS = 2_000;
/** How long to wait for the position that goes with a lap time. */
const LATE_MS = 500;
/** A car that has been out this long is parked: its data is not kept. */
const PARKED_MS = 30 * 60_000;
/** A lap that began longer ago than this is not read back from history. */
const READ_BACK_MS = 2 * 3600_000;
const SPARE_SAMPLES = 2_000;

/**
 * Where the car is in a lap:
 * `waiting` no lap has begun; `lap` from the line, comparable; `pit` since
 * the pit entry line; `out` since the pit exit line; `part` timing began
 * part-way round; `parked` stopped on track for a long time.
 */
export type Phase = "waiting" | "lap" | "pit" | "out" | "part" | "parked";

interface Samples {
  t: number[];
  v: number[];
  /** The first one not yet put on the lap's distance. */
  next: number;
  /** The time from which every sample is held; NaN until that is known. */
  from: number;
  /** The newest time on the feed when the channel was asked for. */
  asked: number;
  calculated: boolean;
}

interface Trace {
  series: Map<string, Series>;
  /** How far round it got. */
  x: number;
}

export interface Missing {
  names: string[];
  from: number;
  to: number;
}

export class LiveLap {
  phase: Phase = "waiting";
  /** When the lap began, in capture time. */
  start = NaN;
  /** When the car crossed the pit entry line. */
  pitAt = NaN;
  /** The lap before this one, where it was a whole lap driven on track. */
  previous: Trace | null = null;
  /** Counts what has been put on the lap, so what is drawn from it can tell. */
  version = 0;

  private readonly channels = new Map<string, Samples>();
  private readonly isHeld: (name: string) => boolean;
  private trace: Trace = { series: new Map(), x: NaN };
  private placeT: number[] = [];
  private placeX: number[] = [];
  private gaps: [number, number][] = [];
  private placer = new Placer(null);
  private reference: LapData | null = null;
  private inPit = false;
  private pitNext = 0;
  private cursor = 0;
  /** The time the trace begins: the line, or the pit exit. */
  private traceFrom = NaN;
  private whole = false;
  /** Where the trace was first placed, to tell a lap that came back to where it began. */
  private began: [number, number] | null = null;
  private newest = NaN;
  private deltaOpen = false;

  constructor(isHeld: (name: string) => boolean) {
    this.isHeld = isHeld;
  }

  // ---- what comes in ------------------------------------------------------

  /** Forget everything: a seek, or another view. */
  clear(): void {
    const names = [...this.channels.keys()];
    this.channels.clear();
    this.newest = NaN;
    this.previous = null;
    this.want(names);
    this.restart();
  }

  /** The channels to keep. */
  want(names: string[]): void {
    const wanted = new Set([...LIVE_LAP_CHANNELS, ...names]);
    for (const name of this.channels.keys()) {
      if (wanted.has(name)) continue;
      this.channels.delete(name);
      this.trace.series.delete(name);
    }
    for (const name of wanted) {
      if (this.channels.has(name)) continue;
      this.channels.set(name, { t: [], v: [], next: 0, from: NaN, asked: this.newest, calculated: false });
    }
  }

  take(name: string, t: number, v: number): void {
    const s = this.channels.get(name);
    if (!s || t < s.t[s.t.length - 1]) return;
    s.t.push(t);
    s.v.push(v);
    if (Number.isNaN(s.from)) s.from = t;
    if (!(t <= this.newest)) this.newest = t;
  }

  /** The lap to compare with, once its samples are here; null for none. */
  setReference(reference: LapData | null): void {
    if (reference === this.reference) return;
    this.reference = reference;
    this.placer = new Placer(reference?.ruler() ?? null);
    this.restart();
    this.advance();
  }

  /** A channel worked out from others, whole. */
  setCalculated(name: string, t: number[], v: number[]): void {
    const s = this.channels.get(name);
    if (!s) return;
    Object.assign(s, { t, v, next: 0, from: -Infinity, calculated: true });
    this.trace.series.delete(name);
    this.mapChannels();
  }

  samples(name: string): { t: number[]; v: number[] } | null {
    return this.channels.get(name) ?? null;
  }

  /**
   * What the lap still lacks from before the feed carried it, or null.
   * `patience` is how long a channel that sends nothing is given to send its
   * first sample, in capture time.
   */
  missing(patience: number): Missing | null {
    if (Number.isNaN(this.start) || this.newest - this.start > READ_BACK_MS) return null;
    const names: string[] = [];
    let to = -Infinity;
    for (const [name, s] of this.channels) {
      if (s.calculated) continue;
      if (Number.isNaN(s.from)) {
        if (Number.isNaN(s.asked)) s.asked = this.newest;
        // Whether the car is in the pits is said at each line, seldom enough
        // to look silent, and decides what the rest means: ask at once.
        if (name !== IN_PIT_CHANNEL && this.newest - s.asked < patience) continue;
        s.from = this.newest;
      }
      if (s.from <= this.start + LATE_MS) continue;
      names.push(name);
      if (s.from > to) to = s.from;
    }
    return names.length > 0 ? { names, from: this.start, to } : null;
  }

  /** History for what `missing` named. Samples the feed has delivered are kept. */
  fill(asked: Missing, found: Record<string, { t: ArrayLike<number>; v: ArrayLike<number> } | undefined>): void {
    // The lap has ended since it was asked for.
    if (asked.from < this.start - NEW_LAP_MS) return;
    let position = false;
    for (const name of asked.names) {
      const s = this.channels.get(name);
      if (!s) continue;
      const before = found[name];
      const first = s.t.length > 0 ? s.t[0] : Infinity;
      const t: number[] = [];
      const v: number[] = [];
      for (let i = 0; before && i < before.t.length && before.t[i] < first; i++) {
        t.push(before.t[i]);
        v.push(before.v[i]);
      }
      s.t = t.concat(s.t);
      s.v = v.concat(s.v);
      s.from = asked.from;
      s.next = 0;
      this.trace.series.delete(name);
      if (LIVE_LAP_CHANNELS.includes(name)) position = true;
    }
    if (position) this.restart();
    this.advance();
  }

  // ---- what goes out ------------------------------------------------------

  /** Whether the reference lap means anything beside this one now. */
  get comparing(): boolean {
    return this.phase === "lap" && this.reference !== null;
  }

  /** How far round the car is, in metres; NaN while that is not known. */
  get x(): number {
    return this.trace.x;
  }

  /** The length of the axis: the reference lap, or as far as the car has been. */
  get extent(): number {
    const length = this.placer.ruler?.length ?? this.previous?.x ?? 0;
    return Math.max(length, this.trace.x || 0);
  }

  series(name: string): Series | null {
    if (name === DELTA_CHANNEL && !this.comparing) return null;
    return this.trace.series.get(name) ?? null;
  }

  /** A channel's samples on the trace, for a panel that pairs channels by time. */
  columns(name: string): { t: number[]; avg: number[] } | null {
    const s = this.channels.get(name);
    if (!s || this.placeT.length === 0) return null;
    const from = first(s.t, Math.max(this.traceFrom, this.placeT[0]));
    const to = first(s.t, this.placeT[this.placeT.length - 1] + 0.001);
    return { t: s.t.slice(from, to), avg: s.v.slice(from, to) };
  }

  xOfT(t: number): number {
    return interpolate(this.placeT, this.placeX, this.placeT.length, t);
  }

  // ---- following the lap --------------------------------------------------

  /** Take the lap up to the newest position there is. */
  advance(): void {
    const elapsed = this.channels.get(ELAPSED_CHANNEL);
    if (!elapsed) return;
    const position = POSITION.map((name) => this.channels.get(name)!);
    const [metres, lat, lon] = position;
    while (this.cursor < elapsed.t.length) {
      const t = elapsed.t[this.cursor];
      const late = this.newest - t > LATE_MS;
      if (!late && position.some((s) => !(s.t[s.t.length - 1] >= t - 0.5))) break;
      const start = t - elapsed.v[this.cursor] * 1000;
      if (!(Math.abs(start - this.start) <= NEW_LAP_MS)) {
        // Where the car was when the lap began, before what it did in it.
        this.crossPitLines(start);
        if (Number.isNaN(this.start)) this.begin(start, t);
        else this.newLap(start, t);
      }
      this.crossPitLines(t);
      this.cursor++;
      if (this.phase === "pit" || this.phase === "parked") continue;
      if (t - this.traceFrom > PARKED_MS) {
        this.mapChannels();
        this.phase = "parked";
        this.pitAt = t;
        continue;
      }
      const at = (s: Samples) => near(s, t);
      this.put(t, elapsed.v[this.cursor - 1], at(lat), at(lon), at(metres));
    }
    this.mapChannels();
    if (this.phase === "pit" || this.phase === "parked") this.dropStopped(elapsed);
  }

  /** Begin again from the samples held. */
  private restart(): void {
    this.phase = "waiting";
    this.start = this.pitAt = this.traceFrom = NaN;
    this.cursor = this.pitNext = 0;
    this.inPit = false;
    this.newTrace();
  }

  private newTrace(): void {
    this.trace = { series: new Map(), x: NaN };
    this.placeT = [];
    this.placeX = [];
    this.gaps = [];
    this.deltaOpen = false;
    this.began = null;
    for (const s of this.channels.values()) s.next = 0;
    this.version++;
  }

  private begin(start: number, t: number): void {
    this.start = this.traceFrom = start;
    this.pitAt = NaN;
    this.whole = t - start < AT_LINE_MS;
    this.phase = this.inPit ? "pit" : "lap";
    if (this.inPit) this.pitAt = start;
    if (this.whole) this.placer.startAtLine();
    else this.placer.seek();
  }

  private newLap(start: number, t: number): void {
    this.mapChannels();
    const whole = this.phase === "lap" && this.whole && start > this.start && this.cameRound(t);
    this.previous = whole ? this.trace : null;
    for (const [name, s] of this.channels) {
      // The one before the line stays: a held value is still in force.
      const drop = Math.max(first(s.t, start) - 1, 0);
      s.t.splice(0, drop);
      s.v.splice(0, drop);
      if (name === ELAPSED_CHANNEL) this.cursor -= drop;
      if (name === IN_PIT_CHANNEL) this.pitNext = Math.max(this.pitNext - drop, 0);
      // The line was crossed in a silence: the start is to be read back.
      if (t - start >= AT_LINE_MS && !s.calculated) s.from = t;
    }
    this.newTrace();
    this.begin(start, t);
  }

  /**
   * Whether the lap ends where it began. Timing can begin at another line,
   * and with no reference lap nothing else says that the lap was a part one.
   */
  private cameRound(t: number): boolean {
    const lat = near(this.channels.get(LAT_CHANNEL)!, t);
    const lon = near(this.channels.get(LON_CHANNEL)!, t);
    if (!this.began || Number.isNaN(lat) || Number.isNaN(lon)) return false;
    return metresBetween(this.began, [lat, lon]) <= NEAR_LINE_M;
  }

  private crossPitLines(t: number): void {
    const s = this.channels.get(IN_PIT_CHANNEL)!;
    for (; this.pitNext < s.t.length && s.t[this.pitNext] <= t; this.pitNext++) {
      const at = s.t[this.pitNext];
      const now = s.v[this.pitNext] > 0;
      const before = this.inPit;
      this.inPit = now;
      // What was so when the lap began is where it began, not a crossing.
      if (now === before || Number.isNaN(this.start) || at <= this.start) continue;
      if (now) {
        this.mapChannels();
        this.phase = "pit";
        this.pitAt = at;
      } else if (this.phase === "pit" || this.phase === "parked") {
        this.phase = "out";
        this.newTrace();
        this.traceFrom = at;
        this.placer.seek();
      }
    }
  }

  private put(t: number, elapsed: number, lat: number, lon: number, metres: number): void {
    let x = this.placer.place(lat, lon, metres);
    const atLine = this.placeT.length === 0 && this.phase === "lap" && this.whole;
    if (atLine && this.placer.ruler && Number.isFinite(lat) && !this.placer.matched) {
      const [east, north] = this.placer.ruler.ground(lat, lon);
      const line = this.placer.ruler.nearest(east, north, 0, NEAR_LINE_M);
      if (line && line.off > NEAR_LINE_M) {
        // Timing began at another line: the lap time is not one to compare.
        this.phase = "part";
        this.placer.seek();
        x = NaN;
      }
    }
    if (Number.isNaN(x)) return;
    const last = this.placeT.length - 1;
    if (last < 0 && Number.isFinite(lat) && Number.isFinite(lon)) this.began = [lat, lon];
    if (last >= 0 && t - this.placeT[last] > GAP_MS) this.gaps.push([this.placeT[last], t]);
    this.placeT.push(t);
    this.placeX.push(x);
    this.trace.x = x;
    this.version++;
    const reference = this.reference;
    if (this.phase !== "lap" || !reference) return;
    if (this.placer.matched || !this.placer.ruler) {
      const theirs = (reference.tOfX(x, "distance") - reference.info.start_ms) / 1000;
      this.seriesOf(DELTA_CHANNEL, "s").append(x, elapsed - theirs);
      this.deltaOpen = true;
    } else if (this.deltaOpen) {
      this.seriesOf(DELTA_CHANNEL, "s").append(x, NaN);
      this.deltaOpen = false;
    }
  }

  private seriesOf(name: string, units = ""): Series {
    let s = this.trace.series.get(name);
    if (!s) this.trace.series.set(name, (s = new Series(name, units)));
    return s;
  }

  /** Put what has arrived on the lap's distance, as far as the car has been placed. */
  private mapChannels(): void {
    const n = this.placeT.length;
    if (n === 0) return;
    const until = this.placeT[n - 1];
    // Nothing can be drawn from before the car was first found on the lap.
    const from = Math.max(this.traceFrom, this.placeT[0]);
    for (const [name, s] of this.channels) {
      const held = this.isHeld(name);
      let out: Series | null = null;
      for (; s.next < s.t.length && s.t[s.next] <= until; s.next++) {
        const t = s.t[s.next];
        // Before the trace begins only a held value matters: the last one,
        // which is in force at its start.
        if (t < from && (!held || s.t[s.next + 1] < from)) continue;
        out ??= this.seriesOf(name);
        const before = s.next > 0 ? s.t[s.next - 1] : t;
        if (!held && t - before > GAP_MS && before >= from && this.silent(before, t)) {
          out.append(this.xOfT(before), NaN);
        }
        out.append(this.xOfT(t), s.v[s.next]);
      }
    }
  }

  /** Whether the position went missing as well, somewhere between two times. */
  private silent(from: number, to: number): boolean {
    return this.gaps.some(([a, b]) => a < to && b > from);
  }

  /** While the car is stopped nothing is drawn: do not keep hours of it. */
  private dropStopped(elapsed: Samples): void {
    // Not before the start of the lap has been read back: it may say that the
    // car was not stopped.
    if (this.missing(Infinity)) return;
    for (const [name, s] of this.channels) {
      if (name === IN_PIT_CHANNEL || s.calculated) continue;
      const from = first(s.t, this.pitAt + 0.001);
      const to = s === elapsed ? this.cursor - 1 : s.t.length - 1;
      if (to - from < SPARE_SAMPLES) continue;
      s.t.splice(from, to - from);
      s.v.splice(from, to - from);
      s.next = Math.min(s.next, from);
      if (s === elapsed) this.cursor -= to - from;
    }
  }
}

/** The index of the first time at or after `t`. */
function first(times: number[], t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** A position channel's value at a time, or NaN when it was silent then. */
function near(s: Samples, t: number): number {
  const i = first(s.t, t);
  const gap = Math.min(i < s.t.length ? s.t[i] - t : Infinity, i > 0 ? t - s.t[i - 1] : Infinity);
  return gap > LATE_MS ? NaN : interpolate(s.t, s.v, s.t.length, t);
}
