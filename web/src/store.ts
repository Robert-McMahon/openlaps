// The page's data: per-channel samples, the shared time view and the clock.
//
// A channel's samples come from two places. `hist` is what the database
// returned for the current view, already reduced to about a bucket per
// pixel. `tail` is every sample the feed has delivered since, at full rate.
// The two never overlap: a history answer trims the tail to what follows it.

export interface ChannelInfo {
  name: string;
  units: string;
}

export interface Info {
  vehicle: string;
  stream_last_ms: number | null;
  server_ms: number;
  replay_rates: number[];
  camera_url: string;
  session_control_url: string;
}

const TAIL_START_CAPACITY = 4096;
const TAIL_MAX = 240_000;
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
    let i = Math.max(lowerBound(this.histT, hEnd, from) - 1, 0);
    for (; i < hEnd && this.histT[i] <= to; i++) {
      visit(this.histT[i], this.histMin[i], this.histMax[i], this.histAvg[i]);
    }
    let j = lowerBound(this.tailT, this.tailN, from);
    // The carry-in point, unless history already supplied one.
    if (j > 0 && (hEnd === 0 || this.histT[hEnd - 1] < this.tailT[j - 1])) j--;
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
    return t - at <= Math.max(HOLD_MS, 3 * this.bucketMs) ? value : NaN;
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
export const MAX_SPAN_MS = 48 * 3600_000;
const HISTORY_POINTS = 1600;
const HISTORY_MARGIN = 0.25;
// The database trails the feed by its ingest cadence; newer buckets than
// this are left to the tail.
const LIVE_SETTLE_MS = 3_000;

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
  channels: ChannelInfo[] = [];

  span = 60_000;
  follow = true;
  end = 0;
  cursor: number | null = null;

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
    this.channels = channels;
    for (const c of channels) this.units.set(c.name, c.units);
  }

  // ---- channels -----------------------------------------------------------

  acquire(name: string): Series {
    let s = this.series.get(name);
    if (!s) {
      s = new Series(name, this.units.get(name) ?? "");
      this.series.set(name, s);
    }
    this.refs.set(name, (this.refs.get(name) ?? 0) + 1);
    if (this.refs.get(name) === 1) this.onChannelsChanged();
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
    this.onChannelsChanged();
  }

  activeChannels(): string[] {
    return [...this.series.keys()].sort();
  }

  // ---- clock and view -----------------------------------------------------

  wallNow(): number {
    return Date.now() + this.serverOffset;
  }

  /** The time the right-hand edge of a following chart shows. */
  clock(): number {
    let now: number;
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

  zoom(factor: number, anchor: number): void {
    const end = this.viewEnd();
    const span = Math.min(Math.max(this.span * factor, MIN_SPAN_MS), MAX_SPAN_MS);
    if (!this.follow) {
      // Keep the time under the pointer where it is.
      const fraction = (end - anchor) / this.span;
      this.end = anchor + fraction * span;
    }
    this.span = span;
  }

  pan(deltaMs: number): void {
    const end = this.viewEnd() + deltaMs;
    const now = this.clock();
    if (end >= now) {
      this.follow = true;
    } else {
      this.follow = false;
      this.end = end;
    }
  }

  // ---- mode ---------------------------------------------------------------

  private reset(): void {
    for (const s of this.series.values()) s.clear();
    this.epoch++;
    this.fetched = null;
    this.followFetches = 0;
    this.lastSampleT = 0;
    this.shown = 0;
    this.follow = true;
    this.cursor = null;
  }

  goLive(): void {
    this.mode = "live";
    this.rate = 1;
    this.reset();
  }

  startReplay(fromMs: number, rate: number, keep = false): void {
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
    if (this.fetching || this.series.size === 0) return;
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
    const settle = this.mode === "live" ? LIVE_SETTLE_MS : 0;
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
        s.histT = Float64Array.from(columns.t.slice(0, n));
        s.histAvg = Float64Array.from(columns.avg.slice(0, n));
        s.histMin = Float64Array.from(columns.min.slice(0, n));
        s.histMax = Float64Array.from(columns.max.slice(0, n));
        s.bucketMs = bucket;
        s.trimTailBefore(boundary);
      }
      this.fetched = { key, from, to, span, at: performance.now(), follow, count: this.followFetches };
      this.historyNote = `${body.source}${bucket ? ` ${formatBucket(bucket)}` : ""}`;
    } catch (error) {
      this.historyNote = "history unavailable";
      // Do not hammer a database that is down.
      this.lastFetchStart = performance.now() + 3_000;
      console.warn(error);
    } finally {
      this.fetching = false;
    }
  }
}

function formatBucket(ms: number): string {
  if (ms >= 60_000) return `${ms / 60_000} min`;
  if (ms >= 1_000) return `${ms / 1_000} s`;
  return `${ms} ms`;
}
