// A readouts panel: one tile per channel with its value in large type,
// coloured by the channel's limits. Shows the newest value, or the value at
// the shared crosshair while there is one. A value that has stopped arriving
// goes to a dash, so a tile never keeps showing a number from a silent car;
// a channel that is only sent when it changes (a lap number) keeps its value.

import type { GroupPanelPartInitParameters, IContentRenderer } from "dockview-core";
import { stateOf } from "./limits";
import { openPicker } from "./picker";
import { ReferenceTick } from "./reference";
import { DELTA_CHANNEL, type Series, type Store } from "./store";
import { formatLapTime } from "./trace";

const MOST = 24;
const REFRESH_MS = 80;

interface Tile {
  name: string;
  series: Series;
  box: HTMLElement;
  value: HTMLElement;
  /** The reference lap's value at the same place. */
  reference: HTMLElement;
}

export const readoutPanels = new Set<ReadoutsPanel>();

export class ReadoutsPanel implements IContentRenderer {
  readonly element = document.createElement("div");
  private readonly add = document.createElement("button");
  private readonly tiles: Tile[] = [];
  private params: GroupPanelPartInitParameters | null = null;
  private visible = true;
  private last = 0;
  private readonly reference: ReferenceTick;

  constructor(private readonly store: Store) {
    this.element.className = "readouts";
    this.add.className = "chip-add";
    this.add.textContent = "+ Channel";
    this.add.title = "Add a channel to this panel";
    this.add.onclick = () =>
      openPicker(
        store,
        this.add,
        () => this.tiles.map((t) => t.name),
        MOST,
        (name) => this.addChannel(name),
      );
    // Off to start with: a readout is read at a glance.
    this.reference = new ReferenceTick(store, document, false, (on) =>
      this.params?.api.updateParameters({ reference: on }),
    );
    this.element.append(this.add, this.reference.element);
  }

  init(params: GroupPanelPartInitParameters): void {
    this.params = params;
    this.reference.set(params.params?.reference === true);
    for (const name of (params.params?.channels as string[] | undefined) ?? []) this.addChannel(name, false);
    readoutPanels.add(this);
  }

  onShow(): void {
    this.visible = true;
  }

  onHide(): void {
    this.visible = false;
  }

  dispose(): void {
    readoutPanels.delete(this);
    for (const tile of this.tiles) this.store.release(tile.name);
    this.tiles.length = 0;
  }

  private addChannel(name: string, persist = true): void {
    if (this.tiles.length >= MOST || this.tiles.some((t) => t.name === name)) return;
    const doc = this.element.ownerDocument;
    const make = (tag: string, className: string, text = "") => {
      const node = doc.createElement(tag);
      node.className = className;
      node.textContent = text;
      return node;
    };
    const series = this.store.acquire(name);
    const box = make("div", "readout");
    const value = make("span", "readout-value", "–");
    const remove = make("button", "chip-remove", "×");
    remove.title = `Remove ${name}`;
    remove.onclick = () => this.removeChannel(name);
    const figure = make("div", "readout-figure");
    // A lap time carries its own units: 1:24.40.
    figure.append(value, make("span", "readout-units", this.store.lapTimes.has(name) ? "" : series.units));
    const reference = make("div", "readout-reference");
    reference.hidden = true;
    box.append(make("div", "readout-name", label(name)), figure, reference, remove);
    box.title = name;
    this.element.insertBefore(box, this.add);
    this.tiles.push({ name, series, box, value, reference });
    if (persist) this.persist();
  }

  private removeChannel(name: string): void {
    const index = this.tiles.findIndex((t) => t.name === name);
    if (index < 0) return;
    this.tiles[index].box.remove();
    this.tiles.splice(index, 1);
    this.store.release(name);
    this.persist();
  }

  private persist(): void {
    this.params?.api.updateParameters({ channels: this.tiles.map((t) => t.name) });
  }

  private format(tile: Tile, v: number): string {
    if (Number.isNaN(v)) return "–";
    if (tile.name === DELTA_CHANNEL) return `${v > 0 ? "+" : ""}${v.toFixed(3)}`;
    if (this.store.lapTimes.has(tile.name)) return formatLapTime(v * 1000, 2);
    // A count or a switch has no unit and no fraction to show.
    return tile.series.units === "" && Number.isInteger(v) ? String(v) : formatReadout(v);
  }

  draw(): void {
    const now = performance.now();
    if (!this.visible || now - this.last < REFRESH_MS) return;
    this.last = now;
    const store = this.store;
    const lap = store.kind === "lap";
    const live = store.onLiveLap;
    const withReference = this.reference.on;
    // Where on the lap to read the reference lap: the crosshair, or the car.
    const place = store.cursor ?? (live ? store.live.x : store.lapExtent());
    // A lap has no "newest": without a crosshair, show its end.
    const at = store.cursor ?? (lap ? store.lapExtent() : live ? store.clock() : Math.min(store.viewEnd(), store.clock()));
    for (const tile of this.tiles) {
      // On the lap being driven, only the crosshair and the time against the
      // reference are places on it: the rest is the newest there is.
      const onLap = lap || (live && (store.cursor !== null || tile.name === DELTA_CHANNEL));
      const v = onLap ? store.lapValue(tile.name, 0, place) : tile.series.valueAt(at);
      const text = this.format(tile, v);
      const r = withReference && tile.name !== DELTA_CHANNEL ? store.lapValue(tile.name, 1, place) : NaN;
      const compared = Number.isNaN(r) ? "" : `ref ${this.format(tile, r)}`;
      if (tile.reference.textContent !== compared) {
        tile.reference.textContent = compared;
        tile.reference.hidden = compared === "";
      }
      if (tile.value.textContent !== text) tile.value.textContent = text;
      const state = stateOf(v, store.limits.get(tile.name));
      if (tile.box.dataset.state !== state) tile.box.dataset.state = state;
    }
  }
}

/** Three figures or so: a readout is read at a glance, the traces have the rest. */
function formatReadout(v: number): string {
  const magnitude = Math.abs(v);
  if (v === 0) return "0";
  return v.toFixed(magnitude >= 100 ? 0 : magnitude >= 10 ? 1 : 2);
}

/** "car.oil_pressure" as "oil pressure"; the full name is the tile's tooltip. */
function label(name: string): string {
  return name.replace(/^car\./, "").replace(/_/g, " ");
}
