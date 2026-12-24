// Where a readout changes colour. Limits come from the pit's workbench.yaml,
// in the units shown.

export interface Limits {
  warn_below?: number;
  warn_above?: number;
  critical_below?: number;
  critical_above?: number;
}

export type State = "none" | "ok" | "warn" | "critical";

/** The state of a value: "none" when there is no value or nothing to judge it by. */
export function stateOf(value: number, limits: Limits | undefined): State {
  if (Number.isNaN(value) || !limits) return "none";
  const { warn_below, warn_above, critical_below, critical_above } = limits;
  if (critical_below !== undefined && value < critical_below) return "critical";
  if (critical_above !== undefined && value >= critical_above) return "critical";
  if (warn_below !== undefined && value < warn_below) return "warn";
  if (warn_above !== undefined && value >= warn_above) return "warn";
  return "ok";
}
