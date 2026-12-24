// The points of a g-g plot: pairing the two channels, thinning them to a
// tenth of a second, and the scale that holds them.

const RING_STEP_G = 0.5;
const MIN_REACH_G = 1;
const POINT_MS = 100;

export interface Cloud {
  lateral: Float64Array;
  longitudinal: Float64Array;
  /** Each point's place on the worksheet's axis. */
  x: Float64Array;
  n: number;
}

/** Pair the two channels by time; `xOf` places each pair on the axis. */
export function pairG(
  latT: ArrayLike<number>,
  latV: ArrayLike<number>,
  longT: ArrayLike<number>,
  longV: ArrayLike<number>,
  xOf: (t: number) => number,
): Cloud {
  const cloud: Cloud = {
    lateral: new Float64Array(latT.length),
    longitudinal: new Float64Array(latT.length),
    x: new Float64Array(latT.length),
    n: 0,
  };
  let j = 0;
  for (let i = 0; i < latT.length && longT.length > 0; i++) {
    const t = latT[i];
    while (j + 1 < longT.length && longT[j + 1] <= t) j++;
    // Nothing of the other channel yet: no point to plot.
    if (longT[j] > t) continue;
    const lateral = latV[i];
    const longitudinal = longV[j];
    if (!Number.isFinite(lateral) || !Number.isFinite(longitudinal)) continue;
    cloud.lateral[cloud.n] = lateral;
    cloud.longitudinal[cloud.n] = longitudinal;
    cloud.x[cloud.n] = xOf(t);
    cloud.n++;
  }
  return cloud;
}

/**
 * Means over tenths of a second. A point per raw sample is mostly sensor
 * noise; a tenth of a second is still far shorter than anything the car does.
 */
export function tenths(t: ArrayLike<number>, v: ArrayLike<number>): { t: number[]; v: number[] } {
  const out = { t: [] as number[], v: [] as number[] };
  let bucket = NaN;
  let sum = 0;
  let count = 0;
  const close = () => {
    if (count > 0) {
      out.t.push(bucket * POINT_MS);
      out.v.push(sum / count);
    }
  };
  for (let i = 0; i < t.length; i++) {
    if (!Number.isFinite(v[i])) continue;
    const b = Math.floor(t[i] / POINT_MS);
    if (b !== bucket) {
      close();
      bucket = b;
      sum = 0;
      count = 0;
    }
    sum += v[i];
    count++;
  }
  close();
  return out;
}

/**
 * The radius of the plot in g, on a round ring: enough for all but the
 * stray one point in two hundred, which would otherwise shrink the rest.
 */
export function reach(clouds: (Cloud | null)[]): number {
  const g: number[] = [];
  for (const cloud of clouds) {
    if (!cloud) continue;
    for (let i = 0; i < cloud.n; i++) g.push(Math.hypot(cloud.lateral[i], cloud.longitudinal[i]));
  }
  if (g.length === 0) return MIN_REACH_G;
  g.sort((a, b) => a - b);
  const most = g[Math.min(Math.floor(g.length * 0.995), g.length - 1)];
  return Math.max(Math.ceil(most / RING_STEP_G - 1e-9) * RING_STEP_G, MIN_REACH_G);
}

/** The index of the last point at or before `x`, or -1. */
export function indexAt(cloud: Cloud, x: number): number {
  let lo = 0;
  let hi = cloud.n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cloud.x[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}
