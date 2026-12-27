/**
 * A channel's values as the history endpoint sends them, ready to draw. A
 * null says the channel had no value from that time on, and becomes NaN: the
 * trace stops there and a readout shows a dash.
 */
export function toValues(values: readonly (number | null)[]): Float64Array<ArrayBuffer> {
  return Float64Array.from(values, (v) => v ?? NaN);
}
