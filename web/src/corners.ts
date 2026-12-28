// A corner table: each named section of the lap, with the time through it
// and the speed on the way in, at the slowest point and on the way out, for
// the lap and for the reference lap. Clicking a row shows that section.

import type { GroupPanelPartInitParameters, IContentRenderer } from "dockview-core";
import { cornerRows, pieces, type CornerRow, type SectionFigures } from "./sections";
import { SPEED_CHANNEL, type Store } from "./store";

const REFRESH_MS = 250;
// Under this, a difference is noise in where the section's edges fell.
const LOST_SHOWN_S = 0.05;

export const cornerPanels = new Set<CornersPanel>();

export class CornersPanel implements IContentRenderer {
  readonly element: HTMLElement;
  private visible = true;
  private acquired = false;
  private last = 0;
  private shown = "";

  constructor(private readonly store: Store) {
    this.element = document.createElement("div");
    this.element.className = "corners";
  }

  init(_params: GroupPanelPartInitParameters): void {
    this.store.acquire(SPEED_CHANNEL);
    this.acquired = true;
    cornerPanels.add(this);
  }

  onShow(): void {
    this.visible = true;
  }

  onHide(): void {
    this.visible = false;
  }

  dispose(): void {
    cornerPanels.delete(this);
    if (this.acquired) this.store.release(SPEED_CHANNEL);
    this.acquired = false;
  }

  draw(): void {
    const now = performance.now();
    if (!this.visible || now - this.last < REFRESH_MS) return;
    this.last = now;
    const store = this.store;
    const [lap, reference] = store.laps;
    if (store.kind !== "lap") return this.say("lap-view", "The corner table shows a lap: choose the Lap view");
    if (!lap) return this.say("no-lap", "Choose a lap");
    if (store.sections.length === 0) {
      return this.say("no-sections", "No sections are loaded for this track (tools/track_sections.py)");
    }
    const mine = lap.line(SPEED_CHANNEL, store.frame());
    if (!mine) return this.say("loading", "Loading the lap");
    const theirs = reference?.line(SPEED_CHANNEL, store.frame()) ?? null;
    // Rebuilt only when what it is worked out from changes.
    const key = [
      lap.session,
      lap.info.lap,
      lap.distVersion,
      store.frame()?.distVersion ?? "",
      reference?.info.lap ?? "",
      theirs ? reference!.distVersion : "",
      store.sections.length,
      store.sections[0].name,
    ].join("|");
    if (key === this.shown) return;
    this.shown = key;
    this.render(cornerRows(store.sections, mine, theirs), theirs !== null, mine.extent);
  }

  private say(key: string, text: string): void {
    if (this.shown === key) return;
    this.shown = key;
    const note = this.element.ownerDocument.createElement("div");
    note.className = "corners-note";
    note.textContent = text;
    this.element.replaceChildren(note);
  }

  private render(rows: CornerRow[], withReference: boolean, extent: number): void {
    const doc = this.element.ownerDocument;
    const cell = (tag: "th" | "td", text: string, className = "") => {
      const node = doc.createElement(tag);
      node.textContent = text;
      if (className) node.className = className;
      return node;
    };
    const units = this.store.units.get(SPEED_CHANNEL) || "speed";
    const table = doc.createElement("table");
    const head = doc.createElement("tr");
    head.append(cell("th", "Section", "name"));
    if (withReference) head.append(cell("th", "Time lost (s)"));
    for (const title of [`Entry (${units})`, "Minimum", "Exit", "Time (s)"]) {
      head.append(cell("th", title));
      if (withReference) head.append(cell("th", "ref", "ref"));
    }
    const thead = doc.createElement("thead");
    thead.append(head);
    const body = doc.createElement("tbody");
    let total = 0;
    for (const row of rows) {
      const tr = doc.createElement("tr");
      tr.className = row.section.kind;
      tr.title = `Show ${row.section.name}`;
      tr.onclick = () => this.show(row, extent);
      tr.append(cell("td", row.section.name, "name"));
      if (withReference) {
        tr.append(lostCell(doc, row.lost));
        if (row.lost !== null) total += row.lost;
      }
      const pair = (pick: (f: SectionFigures) => number, decimals: number) => {
        tr.append(cell("td", row.lap ? pick(row.lap).toFixed(decimals) : "–"));
        if (withReference) tr.append(cell("td", row.reference ? pick(row.reference).toFixed(decimals) : "–", "ref"));
      };
      pair((f) => f.entry, 0);
      pair((f) => f.minimum, 0);
      pair((f) => f.exit, 0);
      pair((f) => f.time, 2);
      body.append(tr);
    }
    table.append(thead, body);
    if (withReference) {
      const foot = doc.createElement("tfoot");
      const tr = doc.createElement("tr");
      tr.append(cell("td", rows.every((row) => row.lap) ? "Whole lap" : "Sections driven", "name"), lostCell(doc, total));
      const rest = cell("td", "");
      rest.colSpan = 8;
      tr.append(rest);
      foot.append(tr);
      table.append(foot);
    }
    this.element.replaceChildren(table);
  }

  /** Bring a section into view on every panel of the worksheet. */
  private show(row: CornerRow, extent: number): void {
    const store = this.store;
    const lap = store.laps[0];
    if (!lap) return;
    // The longer part of a section that spans the start line.
    const runs = pieces(row.section, extent);
    const [from, to] = runs.reduce((a, b) => (b[1] - b[0] > a[1] - a[0] ? b : a));
    const place = (metres: number) =>
      store.axis === "distance" ? metres : lap.xOfT(lap.tOfX(metres, "distance"), store.axis);
    store.showStretch(place(from), place(to));
  }
}

function lostCell(doc: Document, lost: number | null): HTMLTableCellElement {
  const node = doc.createElement("td");
  if (lost === null) {
    node.textContent = "–";
    return node;
  }
  node.textContent = `${lost > 0 ? "+" : ""}${lost.toFixed(2)}`;
  if (lost >= LOST_SHOWN_S) node.className = "lost";
  else if (lost <= -LOST_SHOWN_S) node.className = "gained";
  return node;
}
