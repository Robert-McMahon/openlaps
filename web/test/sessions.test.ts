import assert from "node:assert/strict";
import { test } from "node:test";
import { describeSession, lapAt, sessionAt, stintsOf, type SessionInfo } from "../src/sessions.ts";

process.env.TZ = "Australia/Perth";
const at = (text: string) => new Date(`${text}+08:00`).getTime();
const session = (id: string, type: string, start: string, end: string, laps = 10): SessionInfo => ({
  id,
  type,
  track: "Collie",
  start_ms: at(start),
  end_ms: at(end),
  laps,
});
const race = session("r", "race", "2026-11-13T04:33:24", "2026-11-14T16:29:43", 1165);
const practice = session("p", "practice", "2026-11-12T17:24:00", "2026-11-12T17:59:00", 1);
const lap = (n: number, start: number, end: number, stint: number | null = 1, driver = "A") => ({
  lap: n,
  start_ms: start,
  end_ms: end,
  time_s: (end - start) / 1000,
  kind: "flying",
  clean: true,
  driver,
  stint,
});

test("a session is named by type, days, track and laps", () => {
  assert.equal(describeSession(race, [race, practice]), "Race · 13–14 Nov 2026 · Collie · 1165 laps");
  assert.equal(describeSession(practice, [race, practice]), "Practice · 12 Nov 2026 · Collie · 1 lap");
  const months = session("m", "test", "2026-11-30T20:00:00", "2026-12-01T02:00:00");
  assert.equal(describeSession(months, [months]), "Test · 30 Nov – 1 Dec 2026 · Collie · 10 laps");
  assert.equal(describeSession({ ...practice, track: null }, []), "Practice · 12 Nov 2026 · 1 lap");
});

test("sessions that would read the same also say when they started", () => {
  const second = session("p2", "practice", "2026-11-12T19:05:00", "2026-11-12T19:40:00");
  assert.equal(describeSession(second, [practice, second]), "Practice · 12 Nov 2026 · Collie · from 19:05 · 10 laps");
});

test("a time belongs to the session it falls in, and to a stop after its last crossing", () => {
  const all = [race, practice];
  assert.equal(sessionAt(all, race.start_ms + 1)?.id, "r");
  assert.equal(sessionAt(all, race.end_ms + 30 * 60_000)?.id, "r");
  assert.equal(sessionAt(all, race.end_ms + 3 * 3600_000), null);
  assert.equal(sessionAt(all, race.start_ms - 3600_000 * 3), null);
  // A range has to lie inside it whole; the date boxes drop the milliseconds.
  assert.equal(sessionAt(all, race.start_ms - 500, race.end_ms)?.id, "r");
  assert.equal(sessionAt(all, practice.start_ms, race.end_ms), null);
});

test("a session that starts in the trail of another is the one found", () => {
  const next = session("q", "qualifying", "2026-11-12T18:10:00", "2026-11-12T18:20:00");
  assert.equal(sessionAt([next, practice], next.start_ms + 5)?.id, "q");
});

test("the lap at a time, with none before, after or between", () => {
  const laps = [lap(1, 0, 100), lap(2, 100, 200), lap(3, 250, 300)];
  assert.equal(lapAt(laps, 0)?.lap, 1);
  assert.equal(lapAt(laps, 100)?.lap, 2);
  assert.equal(lapAt(laps, 225), null);
  assert.equal(lapAt(laps, 299)?.lap, 3);
  assert.equal(lapAt(laps, 300), null);
  assert.equal(lapAt([], 5), null);
});

test("a stint starts at its first lap", () => {
  const laps = [lap(1, 0, 1, 1, "A"), lap(2, 1, 2, 1, "A"), lap(3, 2, 3, null), lap(4, 3, 4, 2, "B")];
  assert.deepEqual(
    stintsOf(laps).map((s) => [s.number, s.driver, s.lap.lap]),
    [[1, "A", 1], [2, "B", 4]],
  );
});
