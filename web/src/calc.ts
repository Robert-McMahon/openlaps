// Calculated channels: values the car does not send, worked out in the page
// from channels it does. They are defined in the pit's workbench.yaml and
// are drawn, read out and compared between laps like any other channel.

/** One channel divided by another, both averaged over the same interval. */
export interface Ratio {
  of: string;
  to: string;
  scale: number;
  /** The interval both are averaged over, in ms. */
  over_ms: number;
  /** Below this the divisor says nothing (an engine that is not turning). */
  to_at_least: number;
}

export interface Points {
  t: number[];
  v: number[];
}

/** Means per interval, by the interval's number. */
function means(points: Points, over: number): Map<number, number> {
  const sums = new Map<number, [number, number]>();
  for (let i = 0; i < points.t.length; i++) {
    const v = points.v[i];
    if (!Number.isFinite(v)) continue;
    const bucket = Math.floor(points.t[i] / over);
    const held = sums.get(bucket);
    if (held) {
      held[0] += v;
      held[1]++;
    } else {
      sums.set(bucket, [v, 1]);
    }
  }
  const out = new Map<number, number>();
  for (const [bucket, [sum, count]] of sums) out.set(bucket, sum / count);
  return out;
}

/**
 * The ratio over each interval in which both channels have a value, in time
 * order. Averaged first and divided second: two samples taken at different
 * moments do not make a ratio.
 */
export function ratio(of: Points, to: Points, rule: Ratio, over = rule.over_ms): Points {
  const above = means(of, over);
  const below = means(to, over);
  const out: Points = { t: [], v: [] };
  for (const bucket of [...above.keys()].sort((a, b) => a - b)) {
    const divisor = below.get(bucket);
    if (divisor === undefined || divisor < rule.to_at_least || divisor === 0) continue;
    out.t.push(bucket * over);
    out.v.push((above.get(bucket)! / divisor) * rule.scale);
  }
  return out;
}
