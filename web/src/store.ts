// The page's data: per-channel samples, the shared view and the clock.
//
// A worksheet shows one of three kinds of view. "live" follows the car (or a
// replay) on a time axis, or lap by lap on an axis of distance with a
// reference lap (`onLiveLap`). "range" is a fixed stretch of time. "lap" is one
// lap, with an optional reference lap, on an axis of distance or of time
// into the lap. Every panel reads the same view and the same crosshair.
//
// A channel's samples come from two places. `hist` is what the database
// returned for the current view, already reduced to about a bucket per
// pixel. `tail` is every sample the feed has delivered since, at full rate.
// The two never overlap: a history answer trims the tail to what follows it.

import { ratio, type Points, type Ratio } from "./calc";
import type { Limits } from "./limits";
import { DELTA_CHANNEL, DISTANCE_CHANNEL, LapData, LAT_CHANNEL, LON_CHANNEL, type Axis, type LapInfo } from "./lapdata";
import { LIVE_LAP_CHANNELS, LiveLap, type Missing } from "./livelap";
import { pieces, type Section } from "./sections";
import { Series, toColumns } from "./series";

export { DELTA_CHANNEL, DISTANCE_CHANNEL, LapData, LAT_CHANNEL, LON_CHANNEL, Series, type Axis, type LapInfo };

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

export type Kind = "live" | "range" | "lap";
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

/** The history note while the database does not answer. */
export const HISTORY_UNAVAILABLE = "history unavailable";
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
/** The stretch of history kept behind the readouts while the axis is a lap. */
const LIVE_LAP_HISTORY_MS = 60_000;
// The database trails a live feed; ask it for the start of a lap once it has
// caught up with where the feed began.
const READ_BACK_AFTER_MS = 4_000;
const READ_BACK_AGAIN_MS = 3_000;
/** How long a channel may be silent before it is taken to have nothing to send. */
const SILENT_MS = 3_000;
/** The axis before anything says how long the lap is. */
const LEAST_EXTENT_M = 500;

/** A lap as a panel that pairs channels by time reads it. */
export interface LapShape {
  /** Changes when anything drawn from the lap would. */
  key: string;
  label: string;
  columns(name: string): { t: ArrayLike<number>; avg: ArrayLike<number> } | null;
  xOfT(t: number): number;
}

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
  /** What the live view is drawn against: the clock, or distance round the lap. */
  liveAxis: Axis = "time";
  /** The lap being driven, while the live view is by distance. */
  readonly live = new LiveLap((name) => this.held.has(name));
  /** Its number in the session, where the lap list says. */
  liveNumber: number | null = null;
  /** Why there is no reference lap, for the panels to say. */
  referenceNote = "";
  private liveReference: LapData | null = null;
  /** The whole lap is in view, and stays so as its length becomes known. */
  private wholeLap = true;
  private timeSpan = 60_000;
  private readingBack = false;
  private readBackAt = 0;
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
    if (!this.onLiveLap) return;
    for (const [name, rule] of this.ratios) {
      if (!this.series.has(name)) continue;
      const of = this.live.samples(rule.of);
      const to = this.live.samples(rule.to);
      if (!of || !to) continue;
      const made = ratio(of, to, rule);
      this.live.setCalculated(name, made.t, made.v);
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

  // ---- the lap being driven -----------------------------------------------

  /** Whether the live view is on an axis of distance round the lap. */
  get onLiveLap(): boolean {
    return this.kind === "live" && this.liveAxis === "distance";
  }

  /** Whether the axis is a lap's, finished or not. */
  get onLap(): boolean {
    return this.kind === "lap" || this.onLiveLap;
  }

  /** The window of a live view on a time axis, whatever is shown now. */
  get liveSpan(): number {
    return this.onLiveLap ? this.timeSpan : this.span;
  }

  setLiveAxis(axis: Axis): void {
    if (axis === this.liveAxis) return;
    const span = this.liveSpan;
    this.liveAxis = axis;
    this.cursor = null;
    if (this.kind !== "live") return;
    this.follow = true;
    this.enterLive(span);
  }

  /** Set the axis up on arriving in a live view, or on changing its axis. */
  private enterLive(span: number): void {
    this.timeSpan = span;
    this.followLap(this.onLiveLap);
    if (this.onLiveLap) {
      this.axis = "distance";
      this.wholeLap = true;
      this.fit();
    } else {
      this.span = span;
    }
  }

  private followsLap = false;
  /** Have the feed carry what the lap needs, while it is shown. */
  private followLap(on: boolean): void {
    if (on === this.followsLap) return;
    this.followsLap = on;
    for (const name of LIVE_LAP_CHANNELS) {
      if (on) this.acquire(name);
      else this.release(name);
    }
    this.live.clear();
    if (!on) {
      this.liveReference = this.shownReference = null;
      this.live.setReference(null);
    }
  }

  /** The lap to draw the one being driven against. It takes over once it has been read. */
  setLiveReference(session: string, info: LapInfo | null): void {
    const held = this.liveReference;
    if (!info) this.liveReference = null;
    else if (!held || held.session !== session || held.info.lap !== info.lap) {
      this.liveReference = new LapData(session, info);
    }
    if (!info) {
      this.shownReference = null;
      this.live.setReference(null);
    }
  }

  private frameLap: LapData | null = null;
  /** A whole lap of the track, for where its corners are when no reference lap says. */
  setFrame(session: string, info: LapInfo | null): void {
    const held = this.frameLap;
    if (!info) this.frameLap = null;
    else if (held?.session !== session || held.info.start_ms !== info.start_ms) this.frameLap = new LapData(session, info);
  }

  /** The whole lap that says where the track goes: the reference lap, or failing that any clean one. */
  frame(): LapData | null {
    const reference = this.onLiveLap ? this.shownReference : this.laps[1];
    for (const lap of [reference, this.frameLap, this.onLiveLap ? null : this.laps[0]]) {
      if (lap?.info.kind === "flying" && lap.ruler()) return lap;
    }
    return null;
  }

  private fetchFrame(): void {
    const lap = this.frameLap;
    if (!lap || lap.pending.size > 0 || this.frame()) return;
    const missing = LAP_BASE_CHANNELS.filter((name) => !lap.raw.has(name));
    if (missing.length > 0) void this.fetchLap(lap, missing);
  }

  /** The track's sections along `frame()`, whatever the lap shown has reached. */
  frameStretches(): Stretch[] {
    const extent = this.frame()?.extent("distance") ?? 0;
    if (extent <= 0) return [];
    return this.sections.flatMap((section) =>
      pieces(section, extent).map(([from, to]) => ({ name: section.name, kind: section.kind, from, to })),
    );
  }

  /** The reference lap beside the one being driven, while they can be compared. */
  liveReferenceLap(): LapData | null {
    return this.live.comparing ? this.shownReference : null;
  }
  private shownReference: LapData | null = null;

  /** Called every frame in a live view by distance. */
  private advanceLive(): void {
    const live = this.live;
    live.want(this.activeChannels().concat([...this.ratios.keys()].filter((name) => this.series.has(name))));
    const reference = this.liveReference;
    if (reference) {
      this.fetchLacking(reference);
      if (reference !== this.shownReference && reference.ruler()) {
        this.shownReference = reference;
        live.setReference(reference);
      }
    } else {
      this.shownReference = null;
    }
    this.fetchFrame();
    live.advance();
    if (this.wholeLap) this.fit();
    if (this.readingBack || performance.now() < this.readBackAt) return;
    // Channels arrive in slices of capture time, longer ones at a higher rate.
    const missing = live.missing(SILENT_MS * Math.max(this.rate, 1));
    if (!missing || (this.mode === "live" && this.clock() - missing.to < READ_BACK_AFTER_MS)) return;
    void this.readBack(missing);
  }

  private async readBack(missing: Missing): Promise<void> {
    this.readingBack = true;
    const epoch = this.epoch;
    const asked = { ...missing, names: missing.names.slice(0, LAP_FETCH_CHANNELS) };
    try {
      const query = `channels=${encodeURIComponent(asked.names.join(","))}&from=${asked.from}&to=${asked.to}&detail=1`;
      const response = await fetch(`/api/history?${query}`);
      if (!response.ok) throw new Error(`history ${response.status}`);
      const body = await response.json();
      if (epoch !== this.epoch) return;
      const found: Record<string, { t: ArrayLike<number>; v: ArrayLike<number> }> = {};
      for (const name of asked.names) {
        const columns = toColumns(body.series[name] ?? { t: [], avg: [] });
        found[name] = { t: columns.t, v: columns.avg };
      }
      this.live.fill(asked, found);
    } catch (error) {
      this.historyNote = HISTORY_UNAVAILABLE;
      this.readBackAt = performance.now() + READ_BACK_AGAIN_MS;
      console.warn(error);
    } finally {
      this.readingBack = false;
    }
  }

  /** Whether the lap before is the reference lap, and so is drawn already. */
  previousIsReference(referenceDrawn: boolean): boolean {
    const reference = referenceDrawn ? this.liveReferenceLap() : null;
    return reference !== null && Math.abs(reference.info.end_ms - this.live.start) < 1_500;
  }

  /** What to say of the lap being driven, beside its trace. */
  liveNote(): string {
    const live = this.live;
    // Until it has been read, what the car did earlier in the lap is not known.
    if (this.readingBack && live.phase !== "pit") return "Reading the start of the lap";
    if (live.phase === "waiting") return "Waiting for the start/finish line";
    if (live.phase === "pit") return "In pit";
    if (live.phase === "out") return "Out lap";
    if (live.phase === "part") return "Part lap";
    if (live.phase === "parked") return "Stopped";
    return this.shownReference ? "" : this.referenceNote;
  }

  /**
   * The lap (0) or its reference (1), for a panel that pairs channels by time.
   * "frame" is the reference lap of a lap being driven even while the two
   * cannot be compared, so that a map keeps its place.
   */
  lapShape(which: 0 | 1 | "frame"): LapShape | null {
    if (this.onLiveLap && which === 0) {
      const live = this.live;
      return {
        key: `live|${live.start}|${live.version}`,
        label: this.liveNumber === null ? "This lap" : `Lap ${this.liveNumber}`,
        columns: (name) => live.columns(name),
        xOfT: (t) => live.xOfT(t),
      };
    }
    if (which === "frame") {
      const frame = this.frame();
      return (
        frame && {
          key: `${frame.session}|${frame.info.lap}|distance|${frame.distVersion}`,
          label: "",
          columns: (name) => frame.raw.get(name) ?? null,
          xOfT: (t) => frame.xOfT(t, "distance"),
        }
      );
    }
    const lap = this.onLiveLap ? this.liveReferenceLap() : this.laps[which];
    if (!lap || !lap.ready(this.axis)) return null;
    return {
      key: `${lap.session}|${lap.info.lap}|${this.axis}|${lap.distVersion}`,
      label: `${which !== 0 ? "Reference lap" : "Lap"} ${lap.info.lap}`,
      columns: (name) => lap.raw.get(name) ?? null,
      xOfT: (t) => lap.xOfT(t, this.axis),
    };
  }

  /** A channel's value at a place on the lap; nothing ahead of a car still driving it. */
  lapValue(name: string, which: 0 | 1, x: number): number {
    if (this.onLiveLap && which === 0 && !(x <= this.live.x)) return NaN;
    return this.lapSeries(name, which)?.valueAt(x) ?? NaN;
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
    if (this.onLiveLap) return this.end;
    return this.follow ? this.clock() : this.end;
  }

  /** The length of the lap shown, on the current axis; 0 while unknown. */
  lapExtent(): number {
    if (this.onLiveLap) return Math.max(this.live.extent, LEAST_EXTENT_M);
    return this.laps[0]?.extent(this.axis) ?? 0;
  }

  zoom(factor: number, anchor: number): void {
    const end = this.viewEnd();
    const lap = this.onLap;
    this.wholeLap = false;
    const least = lap ? MIN_SPAN_LAP[this.axis] : MIN_SPAN_MS;
    const most = lap ? Math.max(this.lapExtent(), least) : MAX_SPAN_MS;
    const span = Math.min(Math.max(this.span * factor, least), most);
    if (!this.follow || this.onLiveLap) {
      // Keep the place under the pointer where it is.
      const fraction = (end - anchor) / this.span;
      this.end = anchor + fraction * span;
    }
    this.span = span;
    this.clampView();
  }

  pan(delta: number): void {
    const end = this.viewEnd() + delta;
    if (this.kind !== "live" || this.onLiveLap) {
      this.wholeLap = false;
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
    } else if (this.onLap) {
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
    this.wholeLap = true;
    this.span = extent;
    this.end = extent;
  }

  // ---- mode ---------------------------------------------------------------

  private reset(): void {
    for (const s of this.series.values()) s.clear();
    this.live.clear();
    this.liveNumber = null;
    this.readBackAt = 0;
    this.epoch++;
    this.fetched = null;
    this.historyNote = "";
    this.followFetches = 0;
    this.lastSampleT = 0;
    this.received = 0;
    this.shown = 0;
    this.follow = true;
    this.cursor = null;
  }

  goLive(span = this.liveSpan): void {
    this.kind = "live";
    this.mode = "live";
    this.rate = 1;
    this.reset();
    this.enterLive(span);
  }

  /** A fixed stretch of time: no feed, history only. */
  showRange(from: number, to: number): void {
    this.followLap(false);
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
      this.followLap(false);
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

  /** A channel of the lap shown (0), of the reference lap (1), or of the lap before the one being driven (2). */
  lapSeries(name: string, which: 0 | 1 | 2): Series | null {
    if (this.onLiveLap) {
      if (which === 0) return this.live.series(name);
      if (which === 2) return name === DELTA_CHANNEL ? null : (this.live.previous?.series.get(name) ?? null);
      const reference = this.liveReferenceLap();
      const rule = this.ratios.get(name);
      if (reference && rule) this.calculateLap(reference, name, rule);
      return reference?.series(name, "distance", this.units.get(name) ?? "") ?? null;
    }
    if (which === 2) return null;
    if (name === DELTA_CHANNEL) return which === 0 ? this.delta() : null;
    const rule = this.ratios.get(name);
    const lap = this.laps[which];
    if (rule && lap) this.calculateLap(lap, name, rule);
    return this.laps[which]?.series(name, this.axis, this.units.get(name) ?? "") ?? null;
  }

  /** The track's sections along the lap shown, on the current axis. */
  stretches(): Stretch[] {
    if (this.onLiveLap) return this.liveStretches();
    const lap = this.laps[0];
    if (this.kind !== "lap" || !lap || this.sections.length === 0 || !lap.ready("distance")) return [];
    const extent = lap.length(this.frame());
    const key = `${lap.session}|${lap.info.lap}|${lap.distVersion}|${this.axis}|${extent}`;
    const held = this.stretchesHeld;
    if (held && held.key === key && held.sections === this.sections) return held.stretches;
    const place = (metres: number) =>
      this.axis === "distance" ? metres : lap.xOfT(lap.tOfX(metres, "distance"), this.axis);
    const stretches: Stretch[] = [];
    for (const section of this.sections) {
      for (const [from, to] of pieces(section, extent)) {
        // An in lap ends before the last of them.
        if (from >= lap.extent("distance")) continue;
        stretches.push({ name: section.name, kind: section.kind, from: place(from), to: place(to) });
      }
    }
    this.stretchesHeld = { key, sections: this.sections, stretches };
    return stretches;
  }

  private liveStretches(): Stretch[] {
    // Without a reference lap the length of the lap is not known yet.
    const extent = this.shownReference?.extent("distance") ?? 0;
    if (extent <= 0) return [];
    const key = `live|${extent}`;
    const held = this.stretchesHeld;
    if (held && held.key === key && held.sections === this.sections) return held.stretches;
    const stretches = this.sections.flatMap((section) =>
      pieces(section, extent).map(([from, to]) => ({ name: section.name, kind: section.kind, from, to })),
    );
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
    const span = this.liveSpan;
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
      this.enterLive(span);
    }
  }

  /**
   * Where the feed is to replay from: on from the newest sample received. The
   * clock runs a little ahead of it, and starting there would leave a hole.
   */
  feedFrom(): number {
    return this.received > 0 ? this.received + 0.001 : this.clock();
  }
  private received = 0;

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
      if (s) {
        s.append(t, frame[i + 2]);
        if (this.followsLap) this.live.take(names[frame[i]], t, frame[i + 2]);
      }
      if (t > newest) newest = t;
    }
    this.samplesTotal += frame.length / 3;
    if (newest > this.received) this.received = newest;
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
    if (this.onLiveLap) this.advanceLive();
    if (this.fetching || this.activeChannels().length === 0) return;
    const now = performance.now();
    if (now - this.lastFetchStart < 250) return;
    const key = `${this.epoch}|${this.activeChannels().join(",")}`;
    // By distance the axis is no stretch of time: keep a little history, for
    // the readouts.
    const end = this.onLiveLap ? this.clock() : this.viewEnd();
    const span = this.onLiveLap ? LIVE_LAP_HISTORY_MS : this.span;
    const start = end - span;
    const f = this.fetched;
    let stale = !f || f.key !== key;
    if (f && !stale) {
      const ratio = span / f.span;
      stale =
        ratio > 1.25 ||
        ratio < 0.8 ||
        start < f.from ||
        this.follow !== f.follow ||
        (!this.follow && end > f.to + span * 0.02) ||
        // While following, the tail carries the view. Refetch soon after a
        // start, to close the gap the settle time left, and then each minute
        // to fold the tail back into history.
        (this.follow && now - f.at > (f.count <= 1 ? 5_000 : 60_000));
    }
    if (!stale) return;
    const settle = this.kind === "range" || this.mode === "live" ? LIVE_SETTLE_MS : 0;
    const newest = this.clock() - settle;
    const to = this.follow ? newest : Math.min(end + span * HISTORY_MARGIN, newest);
    const from = start - span * HISTORY_MARGIN;
    this.followFetches = this.follow && f && f.key === key ? this.followFetches + 1 : 1;
    void this.fetchHistory(key, from, to, span);
  }

  private async fetchHistory(key: string, from: number, to: number, span: number): Promise<void> {
    this.fetching = true;
    this.lastFetchStart = performance.now();
    const names = this.activeChannels();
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
    for (const lap of this.laps) if (lap) this.fetchLacking(lap);
    this.fetchFrame();
    const [lap, reference] = this.laps;
    if (lap?.ready("distance")) {
      // Both laps by where the car was. The lap's length changes by a few
      // metres; a whole lap in view stays whole.
      const whole = this.axis === "distance" && this.span === this.lapExtent() && this.end === this.span;
      reference?.alignTo(null);
      // Without a reference lap, only a lap that starts in the pits needs a
      // line to be placed on: its own distance does not start at the line.
      const line = reference ?? (lap.info.out_ms ? this.frame() : null);
      lap.alignTo(line?.ruler() ?? null);
      if (whole) this.fit();
    }
    if (this.fitWanted) this.fit();
  }

  private fetchLacking(lap: LapData): void {
    if (lap.pending.size > 0) return;
    const missing = [...LAP_BASE_CHANNELS, ...this.activeChannels()].filter((name) => !lap.raw.has(name));
    if (missing.length > 0) void this.fetchLap(lap, [...new Set(missing)].slice(0, LAP_FETCH_CHANNELS));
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
