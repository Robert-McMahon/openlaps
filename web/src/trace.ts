// A trace panel: channels against the worksheet's axis (time, or distance or
// time into a lap), one lane per unit so every lane has a single y axis. All
// trace panels share the store's view and cursor. In a lap view the lap is
// drawn in one colour and the reference lap behind it in another.

import type { GroupPanelPartInitParameters, IContentRenderer } from "dockview-core";
import { openPicker } from "./picker";
import { ReferenceTick } from "./reference";
import { DELTA_CHANNEL, type Series, type Store } from "./store";

// Categorical slots in fixed order, stepped for the dark surface.
export const SLOTS = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"];
const GRID = "#2c2c2c";
const AXIS_TEXT = "#9c9c9c";
const CURSOR = "#bdbdbd";
const CAR_LINE = "#555555";
const GUTTER = 54;
const AXIS_HEIGHT = 20;
// A second row under the axis, for the names of the track's sections.
const SECTION_ROW = 15;
const CORNER_SHADE = "rgba(255, 255, 255, 0.045)";
const LANE_GAP = 8;
// The lap before the one being driven, until it is driven over.
const PREVIOUS_STRENGTH = 0.35;
// In a lap view colour says which lap, not which channel: the lap is blue
// and the reference lap orange in every panel. Channels that share a lane
// take the next shade of each.
export const LAP_SHADES = ["#338ced", "#8cc0f6", "#1d5fa9"];
export const REFERENCE_SHADES = ["#e76624", "#f3a57c", "#a9440f"];
export const LAP = LAP_SHADES[0];
export const REFERENCE = REFERENCE_SHADES[0];

interface Entry {
  name: string;
  slot: number;
  series: Series;
  chip: HTMLElement;
  swatch: HTMLElement;
  value: HTMLElement;
}

export const tracePanels = new Set<TracePanel>();

export class TracePanel implements IContentRenderer {
  readonly element: HTMLElement;
  private readonly legend: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly entries: Entry[] = [];
  private params: GroupPanelPartInitParameters | null = null;
  private visible = true;
  private drag: { x: number; moved: boolean } | null = null;
  private lastLegend = 0;
  private readonly reference: ReferenceTick;

  constructor(private readonly store: Store) {
    this.element = document.createElement("div");
    this.element.className = "trace";
    this.legend = document.createElement("div");
    this.legend.className = "trace-legend";
    const add = document.createElement("button");
    add.className = "chip-add";
    add.textContent = "+ Channel";
    add.title = "Add a channel to this panel";
    add.onclick = () =>
      openPicker(
        store,
        add,
        () => this.entries.map((e) => e.name),
        SLOTS.length,
        (name) => this.addChannel(name),
      );
    this.reference = new ReferenceTick(store, document, true, (on) =>
      this.params?.api.updateParameters({ reference: on }),
    );
    this.legend.append(add, this.reference.element);
    this.canvas = document.createElement("canvas");
    this.element.append(this.legend, this.canvas);
    this.bindPointer();
  }

  init(params: GroupPanelPartInitParameters): void {
    this.params = params;
    this.reference.set(params.params?.reference !== false);
    const channels = (params.params?.channels as string[] | undefined) ?? [];
    for (const name of channels) this.addChannel(name, false);
    tracePanels.add(this);
  }

  onShow(): void {
    this.visible = true;
  }

  onHide(): void {
    this.visible = false;
  }

  dispose(): void {
    tracePanels.delete(this);
    for (const entry of this.entries) this.store.release(entry.name);
    this.entries.length = 0;
  }

  // ---- channels -----------------------------------------------------------

  private addChannel(name: string, persist = true): void {
    if (this.entries.some((e) => e.name === name) || this.entries.length >= SLOTS.length) return;
    // A colour belongs to its channel for as long as the channel is here:
    // take the lowest slot nobody holds, and never repaint the others.
    const used = new Set(this.entries.map((e) => e.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    const doc = this.element.ownerDocument;
    const chip = doc.createElement("span");
    chip.className = "chip";
    const swatch = doc.createElement("span");
    swatch.className = "chip-swatch";
    swatch.style.background = SLOTS[slot];
    const label = doc.createElement("span");
    label.className = "chip-name";
    label.textContent = name;
    const value = doc.createElement("span");
    value.className = "chip-value";
    const remove = doc.createElement("button");
    remove.className = "chip-remove";
    remove.textContent = "×";
    remove.title = `Remove ${name}`;
    remove.onclick = () => this.removeChannel(name);
    chip.append(swatch, label, value, remove);
    this.legend.insertBefore(chip, this.legend.querySelector(".chip-add"));
    this.entries.push({ name, slot, series: this.store.acquire(name), chip, swatch, value });
    if (persist) this.persist();
  }

  private removeChannel(name: string): void {
    const index = this.entries.findIndex((e) => e.name === name);
    if (index < 0) return;
    this.entries[index].chip.remove();
    this.entries.splice(index, 1);
    this.store.release(name);
    this.persist();
  }

  private persist(): void {
    this.params?.api.updateParameters({ channels: this.entries.map((e) => e.name) });
  }

  // ---- pointer ------------------------------------------------------------

  private timeAt(clientX: number): number {
    const box = this.canvas.getBoundingClientRect();
    const plot = box.width - GUTTER;
    const fraction = (clientX - box.left - GUTTER) / plot;
    return this.store.viewEnd() - this.store.span * (1 - fraction);
  }

  private bindPointer(): void {
    const canvas = this.canvas;
    canvas.addEventListener("pointermove", (event) => {
      if (this.drag) {
        const dx = event.clientX - this.drag.x;
        if (this.drag.moved || Math.abs(dx) > 3) {
          this.drag.moved = true;
          this.drag.x = event.clientX;
          const plot = canvas.getBoundingClientRect().width - GUTTER;
          this.store.pan((-dx / plot) * this.store.span);
        }
      }
      this.store.cursor = this.timeAt(event.clientX);
    });
    canvas.addEventListener("pointerleave", () => {
      if (!this.drag) this.store.cursor = null;
    });
    canvas.addEventListener("pointerdown", (event) => {
      this.drag = { x: event.clientX, moved: false };
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener("pointerup", (event) => {
      this.drag = null;
      canvas.releasePointerCapture(event.pointerId);
    });
    canvas.addEventListener("dblclick", () => {
      if (this.store.onLap) this.store.fit();
      else if (this.store.kind === "live") this.store.follow = true;
    });
    canvas.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        this.store.zoom(Math.exp(event.deltaY * 0.0015), this.timeAt(event.clientX));
      },
      { passive: false },
    );
  }

  // ---- drawing ------------------------------------------------------------

  draw(): void {
    if (!this.visible) return;
    const canvas = this.canvas;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width < 80 || height < 40) return;
    const dpr = canvas.ownerDocument.defaultView?.devicePixelRatio ?? 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = "11px system-ui, sans-serif";

    const store = this.store;
    const end = store.viewEnd();
    const span = store.span;
    const start = end - span;
    const lapView = store.onLap;
    const withReference = this.reference.on;
    // The car's place on the lap it is driving.
    const carX = store.onLiveLap ? store.live.x : NaN;
    // A lap has an end of its own: nothing is held on towards "now".
    const clock = lapView ? -Infinity : store.clock();
    const main = (entry: Entry) => (lapView ? store.lapSeries(entry.name, 0) : entry.series);
    const stretches = lapView ? store.stretches() : [];
    const plotW = width - GUTTER;
    const plotH = height - AXIS_HEIGHT - (stretches.length > 0 ? SECTION_ROW : 0);
    const xOf = (t: number) => GUTTER + ((t - start) / span) * plotW;

    // Lanes: one per unit, in the order the units first appear. Channels
    // without one (a gear, a switch) have nothing in common: a lane each.
    const lanes = new Map<string, Entry[]>();
    for (const entry of this.entries) {
      const key = entry.series.units || entry.name;
      const lane = lanes.get(key);
      if (lane) lane.push(entry);
      else lanes.set(key, [entry]);
    }
    const count = Math.max(lanes.size, 1);
    const laneH = (plotH - LANE_GAP * (count - 1)) / count;

    const ticks = !lapView
      ? timeTicks(start, end, plotW)
      : store.axis === "distance"
        ? distanceTicks(start, end, plotW)
        : lapTimeTicks(start, end, plotW);
    ctx.strokeStyle = GRID;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const t of ticks.at) {
      const x = Math.round(xOf(t)) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotH);
    }
    ctx.stroke();
    ctx.fillStyle = AXIS_TEXT;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (const t of ticks.at) ctx.fillText(ticks.label(t), xOf(t), plotH + 5);

    // The track's sections: corners shaded, and each named under the axis
    // where its name fits.
    const rowTop = plotH + AXIS_HEIGHT;
    for (const stretch of stretches) {
      if (stretch.to <= start || stretch.from >= end) continue;
      const left = Math.max(xOf(stretch.from), GUTTER);
      const right = Math.min(xOf(stretch.to), width);
      if (stretch.kind === "corner") {
        ctx.fillStyle = CORNER_SHADE;
        ctx.fillRect(left, 0, right - left, plotH);
        ctx.fillRect(left, rowTop, right - left, SECTION_ROW - 2);
      }
      if (right - left >= ctx.measureText(stretch.name).width + 6) {
        ctx.fillStyle = AXIS_TEXT;
        ctx.fillText(stretch.name, (left + right) / 2, rowTop + 1);
      }
    }
    ctx.fillStyle = AXIS_TEXT;

    let laneIndex = 0;
    for (const [title, entries] of lanes) {
      const top = laneIndex * (laneH + LANE_GAP);
      laneIndex++;
      // Scale to what is visible, on round numbers so the axis holds still.
      let lo = Infinity;
      let hi = -Infinity;
      const widen = (_t: number, low: number, high: number) => {
        if (low < lo) lo = low;
        if (high > hi) hi = high;
      };
      for (const entry of entries) {
        main(entry)?.forRange(start, end, widen);
        if (withReference) store.lapSeries(entry.name, 1)?.forRange(start, end, widen);
        if (store.onLiveLap) store.lapSeries(entry.name, 2)?.forRange(Math.max(start, carX || 0), end, widen);
      }
      const scale = niceScale(lo, hi, laneH);
      const yOf = (v: number) => top + laneH - ((v - scale.min) / (scale.max - scale.min)) * laneH;

      ctx.strokeStyle = GRID;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillStyle = AXIS_TEXT;
      for (let v = scale.min; v <= scale.max + scale.step / 2; v += scale.step) {
        const y = Math.round(yOf(v)) + 0.5;
        ctx.moveTo(GUTTER, y);
        ctx.lineTo(width, y);
        const edge = v === scale.min ? -5 : v + scale.step > scale.max + scale.step / 2 ? 6 : 0;
        ctx.fillText(formatTick(v, scale.step), GUTTER - 6, y + edge);
      }
      ctx.stroke();
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(title, GUTTER + 6, top + 4);

      ctx.save();
      ctx.beginPath();
      ctx.rect(GUTTER, top - 1, plotW, laneH + 2);
      ctx.clip();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const thickness = Math.max(Math.round(1.5 * dpr), 1);
      const xDevice = (t: number) => Math.round(xOf(t) * dpr);
      const yDevice = (v: number) => Math.round(yOf(v) * dpr - thickness / 2);
      if (store.onLiveLap && !store.previousIsReference(withReference)) {
        // The lap before, ahead of the car only.
        const from = Math.max(start, carX || 0);
        ctx.save();
        ctx.beginPath();
        ctx.rect(xDevice(from), 0, canvas.width - xDevice(from), canvas.height);
        ctx.clip();
        ctx.globalAlpha = PREVIOUS_STRENGTH;
        for (const [index, entry] of entries.entries()) {
          const previous = store.lapSeries(entry.name, 2);
          if (!previous) continue;
          ctx.fillStyle = LAP_SHADES[index % LAP_SHADES.length];
          fillSeries(ctx, previous, from, end, clock, xDevice, yDevice, thickness);
        }
        ctx.restore();
      }
      if (withReference) {
        // The reference lap first, so the lap is drawn over it.
        for (const [index, entry] of entries.entries()) {
          const reference = store.lapSeries(entry.name, 1);
          if (!reference) continue;
          ctx.fillStyle = REFERENCE_SHADES[index % REFERENCE_SHADES.length];
          fillSeries(ctx, reference, start, end, clock, xDevice, yDevice, thickness);
        }
      }
      for (const [index, entry] of entries.entries()) {
        const colour = lapView ? LAP_SHADES[index % LAP_SHADES.length] : SLOTS[entry.slot];
        if (entry.swatch.dataset.colour !== colour) {
          entry.swatch.dataset.colour = colour;
          entry.swatch.style.background = colour;
        }
        const series = main(entry);
        if (!series) continue;
        ctx.fillStyle = colour;
        fillSeries(ctx, series, start, end, clock, xDevice, yDevice, thickness);
      }
      ctx.restore();
    }

    if (store.onLiveLap) {
      if (carX >= start && carX <= end) {
        const x = Math.round(xOf(carX)) + 0.5;
        ctx.strokeStyle = CAR_LINE;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, plotH);
        ctx.stroke();
      }
      const note = store.liveNote();
      if (note) {
        ctx.font = "600 12px system-ui, sans-serif";
        const w = ctx.measureText(note).width + 16;
        ctx.fillStyle = "#3a3a3a";
        ctx.fillRect(width - w - 6, 6, w, 22);
        ctx.fillStyle = "#efefef";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(note, width - w / 2 - 6, 17);
        ctx.font = "11px system-ui, sans-serif";
      }
    }

    // The shared crosshair, and a time readout where it meets the axis.
    const cursor = store.cursor;
    if (cursor !== null && cursor >= start && cursor <= end) {
      const x = Math.round(xOf(cursor)) + 0.5;
      ctx.strokeStyle = CURSOR;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotH);
      ctx.stroke();
      const text = !lapView
        ? formatClock(cursor, true, span < 30_000)
        : store.axis === "distance"
          ? `${cursor.toFixed(0)} m`
          : formatLapTime(cursor, 2);
      const w = ctx.measureText(text).width + 10;
      const left = Math.min(Math.max(x - w / 2, GUTTER), width - w);
      ctx.fillStyle = "#3a3a3a";
      ctx.fillRect(left, plotH + 2, w, AXIS_HEIGHT - 3);
      ctx.fillStyle = "#efefef";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(text, left + w / 2, plotH + 5);
    }

    // Legend values: at the crosshair, or the newest when there is none.
    const now = performance.now();
    if (now - this.lastLegend > 80) {
      this.lastLegend = now;
      const at = cursor ?? (lapView ? carX : Math.min(end, clock));
      for (const entry of this.entries) {
        const v = lapView ? store.lapValue(entry.name, 0, at) : entry.series.valueAt(at);
        let text = Number.isNaN(v) ? "–" : `${formatValue(v)} ${entry.series.units}`;
        if (entry.name === DELTA_CHANNEL) {
          // Signed, so a gain and a loss cannot be mistaken for each other.
          if (!Number.isNaN(v)) text = `${v > 0 ? "+" : ""}${v.toFixed(3)} s`;
        } else if (withReference && store.lapShape(1)) {
          // The reference lap's value at the same place, after the lap's own.
          const r = store.lapValue(entry.name, 1, at);
          text += ` · ref ${Number.isNaN(r) ? "–" : formatValue(r)}`;
        }
        if (entry.value.textContent !== text) entry.value.textContent = text;
      }
    }
  }
}

/**
 * One channel as a held-value line, reduced to one bar per pixel column.
 *
 * Drawn with filled rectangles on device pixels and no path: stroking a dense
 * zigzag costs about a hundred times as much as filling the same columns.
 * Expects the context's transform to be the identity.
 */
function fillSeries(
  ctx: CanvasRenderingContext2D,
  series: Series,
  start: number,
  end: number,
  clock: number,
  xOf: (t: number) => number,
  yOf: (v: number) => number,
  thickness: number,
): void {
  const hold = Math.max(series.holdMs, 3 * series.bucketMs);
  let column = NaN;
  let top = 0;
  let bottom = 0;
  let lastY = 0;
  let lastT = NaN;
  series.forRange(start, end, (t, lo, hi, v) => {
    const x = xOf(t);
    if (Number.isNaN(v)) {
      // The value stopped standing here: hold the last one up to now and stop.
      if (!Number.isNaN(column)) {
        ctx.fillRect(column, top, thickness, bottom - top + thickness);
        if (t - lastT <= hold) ctx.fillRect(column, lastY, x - column, thickness);
      }
      column = NaN;
      return;
    }
    const yHi = yOf(hi);
    const yLo = yOf(lo);
    if (x === column) {
      if (yHi < top) top = yHi;
      if (yLo > bottom) bottom = yLo;
    } else {
      const joined = !Number.isNaN(column) && t - lastT <= hold;
      if (!Number.isNaN(column)) ctx.fillRect(column, top, thickness, bottom - top + thickness);
      if (joined) ctx.fillRect(column, lastY, x - column, thickness);
      column = x;
      // Reach back to the held value so the line has no break at the step.
      top = joined ? Math.min(yHi, lastY) : yHi;
      bottom = joined ? Math.max(yLo, lastY) : yLo;
    }
    lastY = yOf(v);
    lastT = t;
  });
  if (Number.isNaN(column)) return;
  ctx.fillRect(column, top, thickness, bottom - top + thickness);
  // Hold the newest value up to now, but not across a silence.
  const until = Math.min(end, clock, lastT + hold);
  if (until > lastT) ctx.fillRect(column, lastY, xOf(until) - column, thickness);
}

function niceScale(lo: number, hi: number, height: number): { min: number; max: number; step: number } {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { min: 0, max: 1, step: 0.5 };
  if (hi - lo < 1e-9) {
    const pad = Math.abs(hi) > 1 ? Math.abs(hi) * 0.05 : 0.5;
    lo -= pad;
    hi += pad;
  }
  const target = Math.max(Math.floor(height / 45), 2);
  const raw = (hi - lo) / target;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / magnitude;
  const step = (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * magnitude;
  return { min: Math.floor(lo / step) * step, max: Math.ceil(hi / step) * step, step };
}

const TIME_STEPS = [
  100, 200, 500, 1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000,
  1_800_000, 3_600_000, 7_200_000, 10_800_000, 21_600_000, 43_200_000,
];

function timeTicks(start: number, end: number, width: number): { at: number[]; label: (t: number) => string } {
  const wanted = (end - start) / Math.max(width / 110, 2);
  const step = TIME_STEPS.find((s) => s >= wanted) ?? TIME_STEPS[TIME_STEPS.length - 1];
  // Local time, so a tick lands on the minute the pit clock shows.
  const offset = new Date(start).getTimezoneOffset() * 60_000;
  const at: number[] = [];
  for (let t = Math.ceil((start - offset) / step) * step + offset; t <= end; t += step) at.push(t);
  return { at, label: (t) => formatClock(t, step < 60_000, step < 1_000) };
}

const DISTANCE_STEPS = [5, 10, 20, 50, 100, 200, 500, 1_000, 2_000, 5_000];

function distanceTicks(start: number, end: number, width: number): { at: number[]; label: (x: number) => string } {
  const wanted = (end - start) / Math.max(width / 90, 2);
  const step = DISTANCE_STEPS.find((s) => s >= wanted) ?? DISTANCE_STEPS[DISTANCE_STEPS.length - 1];
  const at: number[] = [];
  for (let x = Math.ceil(start / step) * step; x <= end; x += step) at.push(x);
  return { at, label: (x) => `${x} m` };
}

function lapTimeTicks(start: number, end: number, width: number): { at: number[]; label: (x: number) => string } {
  const wanted = (end - start) / Math.max(width / 90, 2);
  const step = TIME_STEPS.find((s) => s >= wanted) ?? TIME_STEPS[TIME_STEPS.length - 1];
  const at: number[] = [];
  for (let x = Math.ceil(start / step) * step; x <= end; x += step) at.push(x);
  return { at, label: (x) => formatLapTime(x, step < 1_000 ? 1 : 0) };
}

/** Milliseconds as a lap time: 1:24.40. */
export function formatLapTime(ms: number, decimals: number): string {
  const sign = ms < 0 ? "-" : "";
  const total = Math.abs(ms) / 1000;
  const minutes = Math.floor(total / 60);
  const seconds = total - minutes * 60;
  const text = seconds.toFixed(decimals).padStart(decimals ? decimals + 3 : 2, "0");
  return `${sign}${minutes}:${text}`;
}

function formatClock(t: number, seconds: boolean, tenths = false): string {
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, "0");
  let text = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (seconds) text += `:${pad(d.getSeconds())}`;
  if (tenths) text += `.${Math.floor(d.getMilliseconds() / 100)}`;
  return text;
}

function formatTick(v: number, step: number): string {
  const decimals = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  return v.toFixed(Math.min(decimals, 6));
}

function formatValue(v: number): string {
  const magnitude = Math.abs(v);
  if (magnitude >= 1000) return v.toFixed(0);
  if (magnitude >= 100) return v.toFixed(1);
  if (magnitude >= 1) return v.toFixed(2);
  return v.toFixed(3);
}
