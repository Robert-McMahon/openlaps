// A g-g panel: cornering g across, acceleration up and braking down, one
// point per tenth of a second over the stretch the worksheet shows.
//
// In a lap view it draws the whole lap faintly with the stretch in view at
// full strength, and the reference lap in its own colour. A fuller, rounder shape means
// more of the tyre is being used, most of all braking and turning at once.
// The shared crosshair is a ring at that moment's g.

import type { GroupPanelPartInitParameters, IContentRenderer } from "dockview-core";
import { indexAt, pairG, reach, tenths, type Cloud } from "./cloud";
import { ReferenceTick } from "./reference";
import type { LapShape, Series, Store } from "./store";
import { LAP, REFERENCE } from "./trace";

export const LATERAL_CHANNEL = "fused.accel_lat";
export const LONGITUDINAL_CHANNEL = "fused.accel_long";

const POINT = LAP;
const GRID = "#2c2c2c";
const AXIS = "#4a4a4a";
const SURFACE = "#191919";
const TEXT_SECONDARY = "#9c9c9c";
const PADDING = 26;
const RING_STEP_G = 0.5;

export const ggPanels = new Set<GgPanel>();

export class GgPanel implements IContentRenderer {
  readonly element: HTMLElement;
  private readonly legend: HTMLElement;
  private readonly keys: HTMLElement;
  private readonly reference: ReferenceTick;
  private params: GroupPanelPartInitParameters | null = null;
  private readonly canvas: HTMLCanvasElement;
  private lateral: Series | null = null;
  private longitudinal: Series | null = null;
  private visible = true;
  private legendText = "";
  // Lap clouds are rebuilt only when the lap, its samples or the axis change.
  private readonly lapClouds = new Map<string, Cloud>();

  constructor(private readonly store: Store) {
    this.element = document.createElement("div");
    this.element.className = "map";
    this.legend = document.createElement("div");
    this.legend.className = "map-legend";
    this.keys = document.createElement("div");
    this.keys.className = "map-keys";
    this.reference = new ReferenceTick(store, document, true, (on) =>
      this.params?.api.updateParameters({ reference: on }),
    );
    this.legend.append(this.keys, this.reference.element);
    this.canvas = document.createElement("canvas");
    this.element.append(this.legend, this.canvas);
  }

  init(params: GroupPanelPartInitParameters): void {
    this.params = params;
    this.reference.set(params.params?.reference !== false);
    this.lateral = this.store.acquire(LATERAL_CHANNEL);
    this.longitudinal = this.store.acquire(LONGITUDINAL_CHANNEL);
    ggPanels.add(this);
  }

  onShow(): void {
    this.visible = true;
  }

  onHide(): void {
    this.visible = false;
  }

  dispose(): void {
    ggPanels.delete(this);
    if (this.lateral) this.store.release(LATERAL_CHANNEL);
    if (this.longitudinal) this.store.release(LONGITUDINAL_CHANNEL);
    this.lateral = this.longitudinal = null;
  }

  private lapCloud(lap: LapShape | null): Cloud | null {
    const lateral = lap?.columns(LATERAL_CHANNEL);
    const longitudinal = lap?.columns(LONGITUDINAL_CHANNEL);
    if (!lap || !lateral || !longitudinal) return null;
    const key = `${lap.key}|${lateral.t.length}`;
    const held = this.lapClouds.get(key);
    if (held) return held;
    const across = tenths(lateral.t, lateral.avg);
    const along = tenths(longitudinal.t, longitudinal.avg);
    const cloud = pairG(across.t, across.v, along.t, along.v, (t) => lap.xOfT(t));
    // A lap being driven has a new cloud each frame; it must not push out the
    // reference lap's.
    if (this.store.onLiveLap && lap.key.startsWith("live")) return cloud;
    if (this.lapClouds.size > 8) this.lapClouds.clear();
    this.lapClouds.set(key, cloud);
    return cloud;
  }

  private timeCloud(start: number, end: number): Cloud | null {
    if (!this.lateral || !this.longitudinal) return null;
    const latT: number[] = [];
    const latV: number[] = [];
    const longT: number[] = [];
    const longV: number[] = [];
    this.lateral.forRange(start, end, (t, _lo, _hi, v) => {
      latT.push(t);
      latV.push(v);
    });
    this.longitudinal.forRange(start, end, (t, _lo, _hi, v) => {
      longT.push(t);
      longV.push(v);
    });
    const across = tenths(latT, latV);
    const along = tenths(longT, longV);
    return pairG(across.t, across.v, along.t, along.v, (t) => t);
  }

  draw(): void {
    if (!this.visible) return;
    const canvas = this.canvas;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width < 60 || height < 60) return;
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
    const lapView = store.onLap;
    const withReference = this.reference.on;
    const end = store.viewEnd();
    const start = end - store.span;
    const main = lapView ? this.lapCloud(store.lapShape(0)) : this.timeCloud(start, end);
    const reference = withReference ? this.lapCloud(store.lapShape(1)) : null;
    this.setLegend(lapView, reference !== null);

    const radius = Math.min(width, height) / 2 - PADDING;
    const cx = width / 2;
    const cy = height / 2;
    const most = reach([main, reference]);
    const scale = radius / most;
    const xOf = (lateral: number) => cx + lateral * scale;
    const yOf = (longitudinal: number) => cy - longitudinal * scale;

    // Rings every half g, and the two axes.
    ctx.lineWidth = 1;
    ctx.strokeStyle = GRID;
    ctx.fillStyle = TEXT_SECONDARY;
    ctx.textAlign = "left";
    ctx.textBaseline = "bottom";
    for (let g = RING_STEP_G; g <= most + 1e-9; g += RING_STEP_G) {
      ctx.beginPath();
      ctx.arc(cx, cy, g * scale, 0, Math.PI * 2);
      ctx.stroke();
      if (Math.abs(g - Math.round(g)) < 1e-9 || most <= 1) ctx.fillText(`${g} g`, cx + 4, cy - g * scale - 1);
    }
    ctx.strokeStyle = AXIS;
    ctx.beginPath();
    ctx.moveTo(cx - radius, Math.round(cy) + 0.5);
    ctx.lineTo(cx + radius, Math.round(cy) + 0.5);
    ctx.moveTo(Math.round(cx) + 0.5, cy - radius);
    ctx.lineTo(Math.round(cx) + 0.5, cy + radius);
    ctx.stroke();
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.fillText("Acceleration", cx, cy - radius - 4);
    ctx.textBaseline = "top";
    ctx.fillText("Braking", cx, cy + radius + 4);
    ctx.textAlign = "right";
    ctx.fillText("Cornering across", cx + radius, cy + radius + 4);

    if (!main || main.n === 0) {
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = TEXT_SECONDARY;
      ctx.fillText(store.kind === "lap" && !store.laps[0] ? "Choose a lap" : "No g in view", cx, cy + radius / 2);
      return;
    }

    const size = Math.max(Math.round(3 * dpr), 2);
    const scatter = (cloud: Cloud, from: number, to: number) => {
      for (let i = from; i <= to; i++) {
        ctx.fillRect(
          Math.round(xOf(cloud.lateral[i]) * dpr - size / 2),
          Math.round(yOf(cloud.longitudinal[i]) * dpr - size / 2),
          size,
          size,
        );
      }
    };
    ctx.save();
    // A stray point beyond the outer ring is not drawn over the labels.
    ctx.beginPath();
    ctx.arc(cx, cy, radius + 1, 0, Math.PI * 2);
    ctx.clip();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // Each lap whole and faint, for context, behind its stretch in view.
    const layer = (cloud: Cloud, colour: string, strength: number) => {
      const first = lapView ? Math.max(indexAt(cloud, start), 0) : 0;
      const last = lapView ? Math.max(indexAt(cloud, end), 0) : cloud.n - 1;
      ctx.fillStyle = colour;
      if (first > 0 || last < cloud.n - 1) {
        ctx.globalAlpha = 0.2;
        scatter(cloud, 0, cloud.n - 1);
      }
      ctx.globalAlpha = strength;
      scatter(cloud, first, last);
    };
    if (reference && reference.n > 0) layer(reference, REFERENCE, 0.6);
    layer(main, POINT, 0.9);
    ctx.restore();

    const ring = (cloud: Cloud, i: number, colour: string) => {
      const x = xOf(cloud.lateral[i]);
      const y = yOf(cloud.longitudinal[i]);
      ctx.beginPath();
      ctx.arc(x, y, 6, 0, Math.PI * 2);
      ctx.fillStyle = SURFACE;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fillStyle = colour;
      ctx.fill();
    };
    const cursor = store.cursor;
    if (cursor !== null) {
      if (reference) {
        const i = indexAt(reference, cursor);
        if (i >= 0) ring(reference, i, REFERENCE);
      }
      const i = indexAt(main, cursor);
      if (i >= 0) ring(main, i, POINT);
    } else if (store.kind === "live" && !(store.onLiveLap && store.live.phase === "pit")) {
      // What the car is doing now.
      ring(main, main.n - 1, POINT);
    }
  }

  private setLegend(lapView: boolean, hasReference: boolean): void {
    const store = this.store;
    const lap = lapView ? store.lapShape(0) : null;
    const reference = hasReference ? store.lapShape(1) : null;
    const note = store.onLiveLap ? store.liveNote() : "";
    const text = lapView ? `${lap?.label ?? ""}|${reference?.label ?? ""}|${note}` : store.kind;
    if (text === this.legendText) return;
    this.legendText = text;
    const doc = this.element.ownerDocument;
    const item = (colour: string, label: string) => {
      const chip = doc.createElement("span");
      chip.className = "map-key";
      const swatch = doc.createElement("span");
      swatch.className = "chip-swatch";
      swatch.style.background = colour;
      chip.append(swatch, label);
      return chip;
    };
    this.keys.replaceChildren();
    if (!lapView) {
      this.keys.append(item(POINT, store.kind === "live" ? "g over the window shown" : "g over the range shown"));
      return;
    }
    if (lap) this.keys.append(item(POINT, note ? `${lap.label} · ${note}` : lap.label));
    if (reference) this.keys.append(item(REFERENCE, reference.label));
  }
}
