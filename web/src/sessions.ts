// Sessions as the toolbar offers them: how each is named, which one a time
// falls in, and the places in one a replay can start from.

import type { LapInfo } from "./store";

export interface SessionInfo {
  id: string;
  type: string;
  track: string | null;
  /** The start of its first lap. */
  start_ms: number;
  /** Its newest crossing of the start/finish line. */
  end_ms: number;
  laps: number;
}

/**
 * How long after its newest crossing a time still belongs to a session: the
 * lap in progress, or a stop, has not been counted yet.
 */
const TRAIL_MS = 3600_000;
// The date boxes hold whole seconds, so a range read back from them can start
// a little before the session it came from.
const SLACK_MS = 1_000;

function days(from: number, to: number): string {
  const a = new Date(from);
  const b = new Date(to);
  const month = (d: Date) => d.toLocaleDateString(undefined, { month: "short" });
  const end = `${b.getDate()} ${month(b)} ${b.getFullYear()}`;
  if (a.toDateString() === b.toDateString()) return end;
  if (a.getFullYear() !== b.getFullYear()) return `${a.getDate()} ${month(a)} ${a.getFullYear()} – ${end}`;
  if (a.getMonth() !== b.getMonth()) return `${a.getDate()} ${month(a)} – ${end}`;
  return `${a.getDate()}–${end}`;
}

/** "Race · 13–14 Nov 2026 · Collie-Long-BEERS · 1165 laps", with a start time where another would read the same. */
export function describeSession(session: SessionInfo, all: SessionInfo[]): string {
  const name = (s: SessionInfo) =>
    [s.type.charAt(0).toUpperCase() + s.type.slice(1), days(s.start_ms, s.end_ms), s.track].filter(Boolean).join(" · ");
  const mine = name(session);
  const alike = all.some((s) => s.id !== session.id && name(s) === mine);
  const start = new Date(session.start_ms);
  const clock = `${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}`;
  return `${mine}${alike ? ` · from ${clock}` : ""} · ${session.laps} ${session.laps === 1 ? "lap" : "laps"}`;
}

/** The session a stretch of time falls in, or null. A single time is a stretch of no length. */
export function sessionAt(sessions: SessionInfo[], from: number, to = from): SessionInfo | null {
  let found: SessionInfo | null = null;
  for (const s of sessions) {
    if (from < s.start_ms - SLACK_MS || to > s.end_ms + TRAIL_MS) continue;
    // The later one, where one session's trail reaches into the next.
    if (!found || s.start_ms > found.start_ms) found = s;
  }
  return found;
}

/** The lap being driven at a time, or null. Laps are in crossing order. */
export function lapAt(laps: LapInfo[], t: number): LapInfo | null {
  let lo = 0;
  let hi = laps.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (laps[mid].end_ms <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo < laps.length && laps[lo].start_ms <= t ? laps[lo] : null;
}

export interface Stint {
  number: number;
  driver: string | null;
  /** Its first lap. */
  lap: LapInfo;
}

/** Each stint of a session, by the lap it starts with. */
export function stintsOf(laps: LapInfo[]): Stint[] {
  const stints: Stint[] = [];
  for (const lap of laps) {
    if (lap.stint === null || stints.some((s) => s.number === lap.stint)) continue;
    stints.push({ number: lap.stint, driver: lap.driver, lap });
  }
  return stints;
}

/** Which lap to draw the one being driven against: by rule, or by its number. */
export type LiveReference = "fastest" | "previous" | number | null;

// A lap ends when the next begins, worked out from two different samples.
const SAME_CROSSING_MS = 1_500;

/** The reference lap for a lap that began at `start`. Only laps finished by then count, except one chosen by number. */
export function referenceLap(laps: LapInfo[], choice: LiveReference, start: number): LapInfo | null {
  if (choice === null) return null;
  if (typeof choice === "number") return laps.find((l) => l.lap === choice) ?? null;
  let found: LapInfo | null = null;
  for (const lap of laps) {
    if (lap.time_s === null || lap.end_ms > start + SAME_CROSSING_MS) continue;
    if (choice === "previous") {
      // A stop is no lap to compare with: the last one driven on track.
      if (lap.kind === "flying") found = lap;
    } else if (lap.clean && (!found || lap.time_s < found.time_s!)) {
      found = lap;
    }
  }
  return found;
}

/** The number of the lap that began at `start`, from the lap that ended there. */
export function lapNumberFrom(laps: LapInfo[], start: number): number | null {
  const before = laps.find((l) => Math.abs(l.end_ms - start) <= SAME_CROSSING_MS);
  if (before) return before.lap + 1;
  return laps.find((l) => Math.abs(l.start_ms - start) <= SAME_CROSSING_MS)?.lap ?? null;
}
