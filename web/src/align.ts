// Where on a reference lap the car is, from its position.
//
// The car's lap distance is added up from its movement, so it depends on the
// line driven: at the same corner two laps of it differ by several metres,
// which reads as tenths of a second in a comparison. Placing the car on the
// reference lap's own line has no such drift.

const METRES_PER_DEGREE = 111_320;
/** Points of a line closer together than this add nothing but receiver noise. */
const LEAST_STEP_M = 0.5;
/**
 * How far to the side of the reference line the car can be and still be on the
 * same piece of track. Clean laps stay within 8 m of each other; a pit lane is
 * further off.
 */
const OFF_LINE_M = 15;
// How far around the expected place to look, each frame of position.
const BEHIND_M = 15;
const AHEAD_M = 60;
/** Movement that shows which way the car is heading. */
const HEADING_M = 2;

/** A value between two samples; the nearest one beyond either end. */
export function interpolate(t: ArrayLike<number>, v: ArrayLike<number>, n: number, at: number): number {
  if (n === 0) return NaN;
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] <= at) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return v[0];
  if (lo === n) return v[n - 1];
  const step = t[lo] - t[lo - 1];
  return v[lo - 1] + (step > 0 ? (at - t[lo - 1]) / step : 0) * (v[lo] - v[lo - 1]);
}

function isFix(lat: number, lon: number): boolean {
  // No fix reads as zero or nothing.
  return Number.isFinite(lat) && Number.isFinite(lon) && (Math.abs(lat) > 1e-6 || Math.abs(lon) > 1e-6);
}

/** The distance between two positions near each other, each as latitude and longitude. */
export function metresBetween(a: [number, number], b: [number, number]): number {
  const perLon = METRES_PER_DEGREE * Math.cos((a[0] * Math.PI) / 180);
  return Math.hypot((b[0] - a[0]) * METRES_PER_DEGREE, (b[1] - a[1]) * perLon);
}

/** A lap's line on the ground, with the lap distance at each point of it. */
export class Ruler {
  readonly px: Float64Array;
  readonly py: Float64Array;
  /** Metres into the lap, never falling. */
  readonly x: Float64Array;
  readonly n: number;
  private readonly lat0: number;
  private readonly lon0: number;
  private readonly perLon: number;

  private constructor(lat: number[], lon: number[], metres: number[]) {
    this.lat0 = lat[0];
    this.lon0 = lon[0];
    this.perLon = METRES_PER_DEGREE * Math.cos((this.lat0 * Math.PI) / 180);
    const px: number[] = [];
    const py: number[] = [];
    const x: number[] = [];
    for (let i = 0; i < lat.length; i++) {
      const [east, north] = this.ground(lat[i], lon[i]);
      const last = x.length - 1;
      if (last >= 0 && Math.hypot(east - px[last], north - py[last]) < LEAST_STEP_M) continue;
      px.push(east);
      py.push(north);
      x.push(last >= 0 ? Math.max(metres[i], x[last]) : metres[i]);
    }
    this.px = Float64Array.from(px);
    this.py = Float64Array.from(py);
    this.x = Float64Array.from(x);
    this.n = x.length;
  }

  static of(
    latT: ArrayLike<number>,
    latV: ArrayLike<number>,
    lonT: ArrayLike<number>,
    lonV: ArrayLike<number>,
    metresAt: (t: number) => number,
  ): Ruler | null {
    const lat: number[] = [];
    const lon: number[] = [];
    const metres: number[] = [];
    for (let i = 0; i < latT.length; i++) {
      const east = interpolate(lonT, lonV, lonT.length, latT[i]);
      const x = metresAt(latT[i]);
      if (!isFix(latV[i], east) || !Number.isFinite(x)) continue;
      lat.push(latV[i]);
      lon.push(east);
      metres.push(x);
    }
    if (lat.length < 2) return null;
    const ruler = new Ruler(lat, lon, metres);
    return ruler.n >= 2 ? ruler : null;
  }

  get length(): number {
    return this.x[this.n - 1];
  }

  ground(lat: number, lon: number): [number, number] {
    return [(lon - this.lon0) * this.perLon, (lat - this.lat0) * METRES_PER_DEGREE];
  }

  /** The nearest place on the line between two distances, and how far off it is. */
  nearest(
    east: number,
    north: number,
    from: number,
    to: number,
    heading: [number, number] | null = null,
  ): { x: number; off: number } | null {
    let i = 0;
    let hi = this.n;
    while (i < hi) {
      const mid = (i + hi) >> 1;
      if (this.x[mid] < from) i = mid + 1;
      else hi = mid;
    }
    let best: { x: number; off: number } | null = null;
    for (i = Math.max(i - 1, 0); i + 1 < this.n && this.x[i] <= to; i++) {
      const dx = this.px[i + 1] - this.px[i];
      const dy = this.py[i + 1] - this.py[i];
      if (heading && dx * heading[0] + dy * heading[1] <= 0) continue;
      const along = ((east - this.px[i]) * dx + (north - this.py[i]) * dy) / (dx * dx + dy * dy);
      const u = Math.min(Math.max(along, 0), 1);
      const off = Math.hypot(this.px[i] + u * dx - east, this.py[i] + u * dy - north);
      if (!best || off < best.off) best = { x: this.x[i] + u * (this.x[i + 1] - this.x[i]), off };
    }
    return best;
  }
}

/**
 * Follows the car along a lap: give it each position in turn and it answers
 * with metres into the lap, never falling.
 *
 * Off the reference line (the pit lane, a gap in the position) it goes on by
 * the car's own distance until the car is back on it. Without a reference
 * line it is the car's own distance throughout.
 */
export class Placer {
  readonly ruler: Ruler | null;
  /** Whether the last position was on the reference line. */
  matched = false;
  private x = NaN;
  private metres = NaN;
  /** Metres driven since the last match, by which the place may be out. */
  private adrift = 0;
  private seen: [number, number] | null = null;
  /** The car is at or after this place, while it is looked for. */
  private least = 0;

  constructor(ruler: Ruler | null) {
    this.ruler = ruler;
  }

  /** The next position is just past the start/finish line. */
  startAtLine(): void {
    this.x = 0;
    this.metres = NaN;
    this.adrift = 0;
    this.seen = null;
  }

  /** The next position could be anywhere: find the car once it shows which way it is going. */
  seek(): void {
    this.x = NaN;
    this.metres = NaN;
    this.adrift = 0;
    this.seen = null;
    this.least = 0;
  }

  /** Metres into the lap, or NaN while the car has not been found. */
  place(lat: number, lon: number, metres: number): number {
    if (this.ruler && !Number.isNaN(this.x) && metres < this.metres - 1) {
      // The car's own distance falls when its agent restarts part-way round.
      // It has moved by an unknown amount since: look for it from there on.
      const sure = this.x - this.adrift;
      this.seek();
      this.least = Math.min(sure, this.ruler.length);
    }
    const moved = Number.isFinite(this.metres) ? Math.max(metres - this.metres, 0) : 0;
    const first = !Number.isFinite(this.metres);
    if (Number.isFinite(metres)) this.metres = metres;
    this.matched = false;
    if (!this.ruler) {
      // Straight from the car, so a lap joined part-way starts part-way.
      this.x = first && Number.isFinite(metres) ? Math.max(metres, this.x || 0) : this.x + moved;
      return this.x;
    }
    if (!Number.isNaN(this.x)) {
      this.x += moved;
      this.adrift += moved;
    }
    if (!isFix(lat, lon)) return this.x;
    const [east, north] = this.ruler.ground(lat, lon);
    if (Number.isNaN(this.x)) {
      if (!this.seen) {
        this.seen = [east, north];
        return NaN;
      }
      const heading: [number, number] = [east - this.seen[0], north - this.seen[1]];
      if (Math.hypot(...heading) < HEADING_M) return NaN;
      const found = this.ruler.nearest(east, north, this.least, this.ruler.length, heading);
      this.seen = [east, north];
      if (!found || found.off > OFF_LINE_M) return NaN;
      this.x = Math.max(found.x, this.least);
      this.adrift = 0;
      this.matched = true;
      return this.x;
    }
    // Past the end of the reference lap there is no line left to match.
    if (this.x - this.adrift >= this.ruler.length) return this.x;
    const slack = this.adrift * 0.1;
    const found = this.ruler.nearest(east, north, this.x - BEHIND_M - slack, this.x + AHEAD_M + slack);
    if (found && found.off <= OFF_LINE_M) {
      // `x` had the car's own movement added: go back to the last sure place.
      this.x = Math.max(this.x - this.adrift, found.x);
      this.adrift = 0;
      this.matched = true;
    }
    return this.x;
  }
}
