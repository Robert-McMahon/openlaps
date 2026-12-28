// Named sections of a lap (corners and the straights between them), and the
// corner table worked out from them.
//
// A section is held as fractions of a lap, because the car's lap distance
// runs a little short or long of the track map the sections were drawn on.
// A section that spans the start line ends at a smaller fraction than it
// starts at.

export interface Section {
  name: string;
  kind: "corner" | "straight";
  /** Where it starts and ends, from 0 to 1 around the lap. */
  start: number;
  end: number;
}

/** What the corner table needs of one lap. */
export interface LapLine {
  /** The lap's length in metres. */
  extent: number;
  /** Where the car joined and left it, when that was not at the line. */
  from?: number;
  to?: number;
  /** When the car reached a distance into the lap, in ms. */
  timeAt(metres: number): number;
  /** Speed at a time. */
  speedAt(ms: number): number;
  /** The lowest speed between two times. */
  slowest(fromMs: number, toMs: number): number;
}

export interface SectionFigures {
  /** Time through the section, in seconds. */
  time: number;
  entry: number;
  minimum: number;
  exit: number;
}

export interface CornerRow {
  section: Section;
  lap: SectionFigures | null;
  reference: SectionFigures | null;
  /** The lap's time through the section less the reference's, in seconds. */
  lost: number | null;
}

/** A section as one or two runs of the lap, from 0 to `extent`. */
export function pieces(section: Section, extent: number): [number, number][] {
  const from = section.start * extent;
  const to = section.end * extent;
  if (section.start <= section.end) return [[from, to]];
  return [
    [from, extent],
    [0, to],
  ];
}

// Two laps of the same track end within a few metres of each other.
const SHORT_M = 20;

export function figures(section: Section, lap: LapLine): SectionFigures | null {
  if (!(lap.extent > 0)) return null;
  let time = 0;
  let minimum = Infinity;
  const runs = pieces(section, lap.extent);
  for (const [from, to] of runs) {
    // Not driven: the car had gone into the pits, or was not out of them yet.
    if (from < (lap.from ?? 0) || to > (lap.to ?? lap.extent) + SHORT_M) return null;
    const t0 = lap.timeAt(from);
    const t1 = lap.timeAt(to);
    if (!Number.isFinite(t0) || !Number.isFinite(t1)) return null;
    time += t1 - t0;
    const slowest = lap.slowest(t0, t1);
    if (slowest < minimum) minimum = slowest;
  }
  const entry = lap.speedAt(lap.timeAt(runs[0][0]));
  const exit = lap.speedAt(lap.timeAt(runs[runs.length - 1][1]));
  if (!Number.isFinite(minimum) || !Number.isFinite(entry) || !Number.isFinite(exit)) return null;
  return { time: time / 1000, entry, minimum, exit };
}

export function cornerRows(sections: Section[], lap: LapLine | null, reference: LapLine | null): CornerRow[] {
  return sections.map((section) => {
    const mine = lap ? figures(section, lap) : null;
    const theirs = reference ? figures(section, reference) : null;
    return { section, lap: mine, reference: theirs, lost: mine && theirs ? mine.time - theirs.time : null };
  });
}
