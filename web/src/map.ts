// A track map panel: the car's line over the stretch the worksheet shows.
//
// In a lap view it draws the whole lap with the stretch in view at full
// strength, the reference lap in its own colour, and each corner named
// beside the track. In a time view it draws the line
// for the visible time range. The shared crosshair is a dot on each line,
// and pointing at the line moves the crosshair to that place.

import type { GroupPanelPartInitParameters, IContentRenderer } from "dockview-core";
import { ReferenceTick } from "./reference";
import { LAT_CHANNEL, LON_CHANNEL, type LapShape, type Series, type Store } from "./store";
import { LAP, REFERENCE } from "./trace";

const LINE = LAP;
const LABEL_OFFSET_PX = 15;
const SURFACE = "#191919";
const TEXT_SECONDARY = "#9c9c9c";
// Room for the corner names outside the line.
const PADDING = 28;
// A stationary car must not be magnified until receiver noise fills the panel.
const MIN_EXTENT_M = 60;
const METRES_PER_DEGREE = 111_320;
const HOVER_REACH_PX = 40;
const LEAST_STEP_PX = 0.5;

interface Line {
  lat: Float64Array;
  lon: Float64Array;
  /** Each point's place on the worksheet's axis. */
  x: Float64Array;
  n: number;
}

interface Bounds {
  south: number;
  north: number;
  west: number;
  east: number;
}

/** Pair latitude and longitude samples by time; `xOf` places each pair on the axis. */
function pair(
  latT: ArrayLike<number>,
  latV: ArrayLike<number>,
  lonT: ArrayLike<number>,
  lonV: ArrayLike<number>,
  xOf: (t: number) => number,
): Line {
  const line: Line = {
    lat: new Float64Array(latT.length),
    lon: new Float64Array(latT.length),
    x: new Float64Array(latT.length),
    n: 0,
  };
  let j = 0;
  for (let i = 0; i < latT.length; i++) {
    const t = latT[i];
    while (j + 1 < lonT.length && lonT[j + 1] <= t) j++;
    if (j >= lonT.length) break;
    const lat = latV[i];
    const lon = lonV[j];
    // No fix reads as zero or nothing; neither is a place on the track.
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || (Math.abs(lat) < 1e-6 && Math.abs(lon) < 1e-6)) continue;
    line.lat[line.n] = lat;
    line.lon[line.n] = lon;
    line.x[line.n] = xOf(t);
    line.n++;
  }
  return line;
}

function widen(bounds: Bounds | null, line: Line): Bounds | null {
  for (let i = 0; i < line.n; i++) {
    const lat = line.lat[i];
    const lon = line.lon[i];
    if (!bounds) bounds = { south: lat, north: lat, west: lon, east: lon };
    if (lat < bounds.south) bounds.south = lat;
    if (lat > bounds.north) bounds.north = lat;
    if (lon < bounds.west) bounds.west = lon;
    if (lon > bounds.east) bounds.east = lon;
  }
  return bounds;
}

/** The index of the last point at or before `x`, or -1. */
function indexAt(line: Line, x: number): number {
  let lo = 0;
  let hi = line.n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (line.x[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

export const mapPanels = new Set<MapPanel>();

export class MapPanel implements IContentRenderer {
  readonly element: HTMLElement;
  private readonly legend: HTMLElement;
  private readonly keys: HTMLElement;
  private readonly reference: ReferenceTick;
  private params: GroupPanelPartInitParameters | null = null;
  private readonly canvas: HTMLCanvasElement;
  private lat: Series | null = null;
  private lon: Series | null = null;
  private visible = true;
  private legendText = "";
  // Lap lines are rebuilt only when the lap, its samples or the axis change.
  private readonly lapLines = new Map<string, Line>();
  // In a time view the frame only grows, so the map holds still as the car laps.
  private timeBounds: Bounds | null = null;
  private timeBoundsKey = "";
  // The main line as last drawn, for the pointer.
  private drawn: { px: Float32Array; py: Float32Array; line: Line } | null = null;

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
    this.canvas.addEventListener("pointermove", (event) => this.point(event));
    this.canvas.addEventListener("pointerleave", () => {
      this.store.cursor = null;
    });
  }

  init(params: GroupPanelPartInitParameters): void {
    this.params = params;
    this.reference.set(params.params?.reference !== false);
    this.lat = this.store.acquire(LAT_CHANNEL);
    this.lon = this.store.acquire(LON_CHANNEL);
    mapPanels.add(this);
  }

  onShow(): void {
    this.visible = true;
  }

  onHide(): void {
    this.visible = false;
  }

  dispose(): void {
    mapPanels.delete(this);
    if (this.lat) this.store.release(LAT_CHANNEL);
    if (this.lon) this.store.release(LON_CHANNEL);
    this.lat = this.lon = null;
  }

  private point(event: PointerEvent): void {
    const drawn = this.drawn;
    if (!drawn) return;
    const box = this.canvas.getBoundingClientRect();
    const x = event.clientX - box.left;
    const y = event.clientY - box.top;
    let best = -1;
    let bestDistance = HOVER_REACH_PX * HOVER_REACH_PX;
    for (let i = 0; i < drawn.line.n; i++) {
      const dx = drawn.px[i] - x;
      const dy = drawn.py[i] - y;
      const distance = dx * dx + dy * dy;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    this.store.cursor = best >= 0 ? drawn.line.x[best] : null;
  }

  private lapLine(lap: LapShape | null): Line | null {
    const lat = lap?.columns(LAT_CHANNEL);
    const lon = lap?.columns(LON_CHANNEL);
    if (!lap || !lat || !lon) return null;
    const key = `${lap.key}|${lat.t.length}`;
    const held = this.lapLines.get(key);
    if (held) return held;
    const line = pair(lat.t, lat.avg, lon.t, lon.avg, (t) => lap.xOfT(t));
    // A lap being driven has a new line each frame; it must not push out the
    // reference lap's.
    if (this.store.onLiveLap && lap.key.startsWith("live")) return line;
    if (this.lapLines.size > 8) this.lapLines.clear();
    this.lapLines.set(key, line);
    return line;
  }

  private timeLine(start: number, end: number): Line | null {
    if (!this.lat || !this.lon) return null;
    const latT: number[] = [];
    const latV: number[] = [];
    const lonT: number[] = [];
    const lonV: number[] = [];
    this.lat.forRange(start, end, (t, _lo, _hi, v) => {
      latT.push(t);
      latV.push(v);
    });
    this.lon.forRange(start, end, (t, _lo, _hi, v) => {
      lonT.push(t);
      lonV.push(v);
    });
    return pair(latT, latV, lonT, lonV, (t) => t);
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
    ctx.font = "12px system-ui, sans-serif";

    const store = this.store;
    const lapView = store.onLap;
    const withReference = this.reference.on;
    const end = store.viewEnd();
    const start = end - store.span;
    const main = lapView ? this.lapLine(store.lapShape(0)) : this.timeLine(start, end);
    const reference = withReference ? this.lapLine(store.lapShape(1)) : null;
    this.setLegend(lapView, reference !== null);

    let bounds: Bounds | null = null;
    // The whole track frames a lap, so the map holds still while it is driven
    // and every corner has its name from the start.
    const frame = lapView ? this.lapLine(store.lapShape("frame")) : null;
    if (lapView) {
      if (main) bounds = widen(bounds, main);
      if (reference) bounds = widen(bounds, reference);
      if (frame) bounds = widen(bounds, frame);
    } else {
      const key = `${store.kind}|${store.epoch}`;
      if (key !== this.timeBoundsKey) {
        this.timeBoundsKey = key;
        this.timeBounds = null;
      }
      if (main) this.timeBounds = widen(this.timeBounds, main);
      bounds = this.timeBounds;
    }
    if (!bounds || !main || (main.n === 0 && !store.onLiveLap)) {
      this.drawn = null;
      ctx.fillStyle = TEXT_SECONDARY;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(store.kind === "lap" && !store.laps[0] ? "Choose a lap" : "No position in view", width / 2, height / 2);
      return;
    }

    // Equirectangular about the middle of the frame: true to shape over a circuit.
    const midLat = (bounds.south + bounds.north) / 2;
    const midLon = (bounds.west + bounds.east) / 2;
    const perLon = METRES_PER_DEGREE * Math.cos((midLat * Math.PI) / 180);
    const metresWide = Math.max((bounds.east - bounds.west) * perLon, MIN_EXTENT_M);
    const metresHigh = Math.max((bounds.north - bounds.south) * METRES_PER_DEGREE, MIN_EXTENT_M);
    const scale = Math.min((width - 2 * PADDING) / metresWide, (height - 2 * PADDING) / metresHigh);
    const xOf = (lon: number) => width / 2 + (lon - midLon) * perLon * scale;
    const yOf = (lat: number) => height / 2 - (lat - midLat) * METRES_PER_DEGREE * scale;

    const px = new Float32Array(main.n);
    const py = new Float32Array(main.n);
    for (let i = 0; i < main.n; i++) {
      px[i] = xOf(main.lon[i]);
      py[i] = yOf(main.lat[i]);
    }
    this.drawn = { px, py, line: main };

    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    const stroke = (from: number, to: number, x: (i: number) => number, y: (i: number) => number) => {
      if (to - from < 1) return;
      ctx.beginPath();
      let atX = x(from);
      let atY = y(from);
      ctx.moveTo(atX, atY);
      for (let i = from + 1; i <= to; i++) {
        const nextX = x(i);
        const nextY = y(i);
        // A car in the pits is thousands of points in one place, slow to draw.
        if (i < to && Math.abs(nextX - atX) < LEAST_STEP_PX && Math.abs(nextY - atY) < LEAST_STEP_PX) continue;
        ctx.lineTo(nextX, nextY);
        atX = nextX;
        atY = nextY;
      }
      ctx.stroke();
    };

    if (reference && reference.n > 1) {
      ctx.strokeStyle = REFERENCE;
      ctx.lineWidth = 2;
      stroke(0,
        reference.n - 1,
        (i) => xOf(reference.lon[i]),
        (i) => yOf(reference.lat[i]),
      );
    }
    ctx.strokeStyle = LINE;
    const first = Math.max(indexAt(main, start), 0);
    const last = Math.max(indexAt(main, end), 0);
    if (lapView && (first > 0 || last < main.n - 1)) {
      // The rest of the lap, for context, behind the stretch in view.
      ctx.globalAlpha = 0.3;
      ctx.lineWidth = 2;
      stroke(0, main.n - 1, (i) => px[i], (i) => py[i]);
      ctx.globalAlpha = 1;
    }
    ctx.lineWidth = 2;
    stroke(lapView ? first : 0, lapView ? last : main.n - 1, (i) => px[i], (i) => py[i]);

    if (frame) {
      this.nameCorners(ctx, frame, Float32Array.from(frame.lon.subarray(0, frame.n), xOf), Float32Array.from(frame.lat.subarray(0, frame.n), yOf));
    }

    const dot = (x: number, y: number, colour: string, radius: number) => {
      ctx.beginPath();
      ctx.arc(x, y, radius + 2, 0, Math.PI * 2);
      ctx.fillStyle = SURFACE;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fillStyle = colour;
      ctx.fill();
    };
    const cursor = store.cursor;
    if (cursor !== null) {
      if (reference) {
        const i = indexAt(reference, cursor);
        if (i >= 0) dot(xOf(reference.lon[i]), yOf(reference.lat[i]), REFERENCE, 4);
      }
      const i = indexAt(main, cursor);
      if (i >= 0) dot(px[i], py[i], LINE, 5);
    } else if (store.onLiveLap) {
      // Where the car is now, in the pits as well.
      const lat = this.lat?.valueAt(store.clock()) ?? NaN;
      const lon = this.lon?.valueAt(store.clock()) ?? NaN;
      if (Number.isFinite(lat) && Number.isFinite(lon)) dot(xOf(lon), yOf(lat), LINE, 5);
    } else if (!lapView && store.kind === "live") {
      // Where the car is now.
      dot(px[main.n - 1], py[main.n - 1], LINE, 5);
    }
  }

  /** Each corner's name beside the middle of it, on the outside of the bend. */
  private nameCorners(ctx: CanvasRenderingContext2D, line: Line, px: Float32Array, py: Float32Array): void {
    const named = new Set<string>();
    const placed: [number, number, number, number][] = [];
    ctx.font = "11px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = TEXT_SECONDARY;
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < line.n; i++) {
      cx += px[i] / line.n;
      cy += py[i] / line.n;
    }
    for (const stretch of this.store.frameStretches()) {
      if (stretch.kind !== "corner" || named.has(stretch.name)) continue;
      const from = Math.max(indexAt(line, stretch.from), 0);
      const to = Math.max(indexAt(line, stretch.to), 0);
      const mid = Math.max(indexAt(line, (stretch.from + stretch.to) / 2), 0);
      if (to <= from) continue;
      // Square to the track, on the outside of the bend: the side away from
      // the chord joining the corner's ends. For a corner too gentle to
      // tell, the side away from the middle of the circuit.
      let nx = -(py[to] - py[from]);
      let ny = px[to] - px[from];
      const length = Math.hypot(nx, ny);
      if (length < 1) continue;
      nx /= length;
      ny /= length;
      let outX = px[mid] - (px[from] + px[to]) / 2;
      let outY = py[mid] - (py[from] + py[to]) / 2;
      if (Math.hypot(outX, outY) < 3) {
        outX = px[mid] - cx;
        outY = py[mid] - cy;
      }
      if (nx * outX + ny * outY < 0) {
        nx = -nx;
        ny = -ny;
      }
      const half = ctx.measureText(stretch.name).width / 2 + 2;
      const canvasW = ctx.canvas.clientWidth;
      const canvasH = ctx.canvas.clientHeight;
      // The outside first; the inside if another name is already there.
      let box: [number, number, number, number] | null = null;
      let x = 0;
      let y = 0;
      for (const side of [1, -1]) {
        x = Math.min(Math.max(px[mid] + side * nx * LABEL_OFFSET_PX, half), canvasW - half);
        y = Math.min(Math.max(py[mid] + side * ny * LABEL_OFFSET_PX, 8), canvasH - 8);
        const tried: [number, number, number, number] = [x - half, y - 7, x + half, y + 7];
        if (!placed.some((b) => tried[0] < b[2] && tried[2] > b[0] && tried[1] < b[3] && tried[3] > b[1])) {
          box = tried;
          break;
        }
      }
      // A name that would sit on another either side is left out.
      if (!box) continue;
      placed.push(box);
      named.add(stretch.name);
      ctx.fillText(stretch.name, x, y);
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
      this.keys.append(item(LINE, store.kind === "live" ? "Line over the window shown" : "Line over the range shown"));
      return;
    }
    if (lap) this.keys.append(item(LINE, note ? `${lap.label} · ${note}` : lap.label));
    if (reference) this.keys.append(item(REFERENCE, reference.label));
  }
}
