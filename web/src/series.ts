// One channel's samples in order, on whichever axis they are held against.

import { toValues } from "./values.ts";

const TAIL_START_CAPACITY = 4096;
const TAIL_MAX = 240_000;
export const EMPTY = new Float64Array(0);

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

  readonly name: string;
  readonly units: string;

  constructor(name: string, units: string) {
    this.name = name;
    this.units = units;
  }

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

export interface Columns {
  t: Float64Array<ArrayBuffer>;
  avg: Float64Array<ArrayBuffer>;
  min: Float64Array<ArrayBuffer>;
  max: Float64Array<ArrayBuffer>;
}

export interface Body {
  t: number[];
  avg: (number | null)[];
  min?: (number | null)[];
  max?: (number | null)[];
}

export function toColumns(body: Body, n = body.t.length): Columns {
  const avg = toValues(body.avg.slice(0, n));
  return {
    t: Float64Array.from(body.t.slice(0, n)),
    avg,
    // Raw samples come without a spread: the minimum and maximum are the value.
    min: body.min ? toValues(body.min.slice(0, n)) : avg,
    max: body.max ? toValues(body.max.slice(0, n)) : avg,
  };
}

export function lowerBound(a: Float64Array, n: number, x: number): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function upperBound(a: Float64Array, n: number, x: number): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
