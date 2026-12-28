// The workbench shell: worksheets, a toolbar for the active worksheet's view,
// and a docking area of panels.
//
// A worksheet is a docked layout plus the view its panels share: live, a
// fixed time range, or one lap. The set of worksheets is a workbook. Workbooks
// are saved on the pit, so every screen can open the same ones; changes stay
// in this tab until "Save".

import {
  createDockview,
  themeAbyss,
  type AddPanelPositionOptions,
  type DockviewApi,
  type GroupPanelPartInitParameters,
  type IContentRenderer,
  type IHeaderActionsRenderer,
} from "dockview-core";
import "./style.css";
import { CornersPanel, cornerPanels } from "./corners";
import { Feed } from "./feed";
import { GgPanel, ggPanels } from "./gg";
import { MapPanel, mapPanels } from "./map";
import { dropFrom } from "./popup";
import { ReadoutsPanel, readoutPanels } from "./readouts";
import type { Section } from "./sections";
import {
  describeSession,
  lapAt,
  lapNumberFrom,
  referenceLap,
  sessionAt,
  stintsOf,
  type LiveReference,
  type SessionInfo,
} from "./sessions";
import { alertsStrip } from "./alerts";
import { HISTORY_UNAVAILABLE, Store, type Axis, type ChannelInfo, type Info, type LapInfo } from "./store";
import { formatLapTime, TracePanel, tracePanels } from "./trace";

// Which workbook this browser opened last.
const OPEN_KEY = "openlaps.workbench.open.v1";
// Unsaved changes to a workbook, per tab, so a reload does not lose them.
const DRAFT_KEY = "openlaps.workbench.draft.v1.";
// Where worksheets were kept before workbooks were saved on the pit.
const LEGACY_KEY = "openlaps.workbench.workbook.v1";
const DEFAULT_WORKBOOK = "default";
const REPLAY_KEY = "openlaps.workbench.replay.v1";
const LAPS_FRESH_MS = 15_000;
const SESSIONS_FRESH_MS = 30_000;
// The session picker's entry for the car as it runs, beside the sessions.
const CAR_NOW = "now";
// After a crossing, how often and for how long to ask for the lap that ended.
const NEW_LAP_POLL_MS = 5_000;
const NEW_LAP_WAIT_MS = 60_000;
const SPANS: [string, number][] = [
  ["10 s", 10_000],
  ["1 min", 60_000],
  ["5 min", 300_000],
  ["30 min", 1_800_000],
  ["2 h", 7_200_000],
];

type ViewState =
  | { kind: "live"; span: number; axis?: Axis; ref?: LiveReference }
  | { kind: "range"; from: number; to: number }
  | { kind: "lap"; session: string; lap: number | null; ref: number | "fastest" | null; axis: Axis };

type Preset = "live" | "lap" | "blank";

/** A panel of a shipped worksheet, placed against one listed before it. */
interface PanelSpec {
  id: string;
  title: string;
  component: "traces" | "readouts" | "map" | "gg" | "corners" | "camera" | "session";
  channels?: string[];
  below?: string;
  right?: string;
  /** Its share of the docking area, from 0 to 1. */
  width?: number;
  height?: number;
}

interface Sheet {
  id: string;
  name: string;
  preset: Preset;
  /** What the worksheet starts as, in place of a preset. */
  panels?: PanelSpec[];
  view: ViewState;
  layout: unknown | null;
}

interface Workbook {
  id: string;
  name: string;
  readonly: boolean;
  sheets: Sheet[];
  active: string;
}

interface WorkbookEntry {
  id: string;
  name: string;
  readonly: boolean;
}

/** A panel that shows another pit page: the camera player, session control. */
class FramePanel implements IContentRenderer {
  readonly element = document.createElement("div");

  constructor(private readonly url: string) {
    this.element.className = "frame";
  }

  init(_params: GroupPanelPartInitParameters): void {
    const frame = document.createElement("iframe");
    frame.src = this.url.replace("{host}", location.hostname);
    frame.allow = "autoplay; fullscreen";
    this.element.append(frame);
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function toLocalInput(ms: number): string {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 19);
}

function newId(): string {
  return `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}

/**
 * What makes a worksheet "changed" for the unsaved-changes marker: its name,
 * its panels and how they are arranged, and the kind of view. Panel sizes
 * and where the view happens to be scrolled are saved, but do not count as
 * a change: they differ between screens.
 */
function sheetSignature(sheet: Sheet): string {
  const view =
    sheet.view.kind === "live"
      ? { kind: "live", span: sheet.view.span, axis: sheet.view.axis === "distance" ? "distance" : undefined }
      : sheet.view.kind === "lap"
        ? { kind: "lap", axis: sheet.view.axis }
        : { kind: "range" };
  // Keys sorted, because a layout read back lists its panels in another order.
  const layout = JSON.stringify(sheet.layout ?? null, (key, value) => {
    if (key === "size" || key === "width" || key === "height" || key === "activeGroup" || key === "activeView") {
      return undefined;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value as object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return value;
  });
  return JSON.stringify({ id: sheet.id, name: sheet.name, view, layout });
}

function slug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${base || "workbook"}-${Math.floor(Math.random() * 46656).toString(36)}`;
}

async function fetchWorkbook(id: string): Promise<Workbook | null> {
  try {
    const response = await fetch(`/api/workbooks/${encodeURIComponent(id)}`);
    if (!response.ok) return null;
    const body = (await response.json()) as Workbook;
    if (!Array.isArray(body.sheets) || body.sheets.length === 0) return null;
    if (!body.sheets.some((sheet) => sheet.id === body.active)) body.active = body.sheets[0].id;
    return body;
  } catch (error) {
    console.warn(error);
    return null;
  }
}

function describeLap(lap: LapInfo): string {
  const time = lap.time_s === null ? "–" : formatLapTime(lap.time_s * 1000, 2);
  const kind = !lap.kind || lap.kind === "flying" ? "" : lap.kind === "stop" ? " · stop + out lap" : ` · ${lap.kind} lap`;
  return `${lap.lap} · ${time}${lap.driver ? ` · ${lap.driver}` : ""}${kind}`;
}

async function main(): Promise<void> {
  const fetchSessions = async (): Promise<SessionInfo[] | null> => {
    try {
      const response = await fetch("/api/sessions");
      if (!response.ok) throw new Error(`sessions ${response.status}`);
      return ((await response.json()) as { sessions: SessionInfo[] }).sessions;
    } catch (error) {
      console.warn(error);
      return null;
    }
  };
  const [info, channelList, sessionList] = await Promise.all([
    fetch("/api/info").then((r) => r.json() as Promise<Info>),
    fetch("/api/channels").then((r) => r.json() as Promise<{ channels: ChannelInfo[] }>),
    fetchSessions(),
  ]);
  // Newest first. Read again while the page is open: see refreshSessions.
  let sessions = sessionList ?? [];
  const store = new Store();
  store.setInfo(info, channelList.channels);
  const feed = new Feed(store);
  // Replaced by the workbook opened below, before anything reads it.
  let workbook: Workbook = { id: "", name: "", readonly: true, sheets: [], active: "" };
  const activeSheet = () => workbook.sheets.find((s) => s.id === workbook.active)!;

  const lapLists = new Map<string, { at: number; laps: LapInfo[] }>();
  const lapsOf = async (session: string, fresh = false): Promise<LapInfo[]> => {
    const held = lapLists.get(session);
    if (!fresh && held && performance.now() - held.at < LAPS_FRESH_MS) return held.laps;
    try {
      const response = await fetch(`/api/laps?session=${encodeURIComponent(session)}`);
      if (!response.ok) throw new Error(`laps ${response.status}`);
      const laps = ((await response.json()) as { laps: LapInfo[] }).laps;
      lapLists.set(session, { at: performance.now(), laps });
      return laps;
    } catch (error) {
      console.warn(error);
      return held?.laps ?? [];
    }
  };

  // The named sections of each track, asked for once. A track without any,
  // or a pit that cannot say, gives a lap view without section names.
  const sectionLists = new Map<string, Section[]>();
  const sectionsOf = async (track: string | null): Promise<Section[]> => {
    if (!track) return [];
    const held = sectionLists.get(track);
    if (held) return held;
    try {
      const response = await fetch(`/api/sections?track=${encodeURIComponent(track)}`);
      if (!response.ok) throw new Error(`sections ${response.status}`);
      const sections = ((await response.json()) as { sections: Section[] }).sections;
      sectionLists.set(track, sections);
      return sections;
    } catch (error) {
      console.warn(error);
      return [];
    }
  };

  // ---- docking area -------------------------------------------------------

  const dock: DockviewApi = createDockview(document.getElementById("dock")!, {
    theme: themeAbyss,
    popoutUrl: "/popout.html",
    createComponent: (options) => {
      if (options.name === "camera") return new FramePanel(info.camera_url);
      if (options.name === "session") return new FramePanel(info.session_control_url);
      if (options.name === "map") return new MapPanel(store);
      if (options.name === "gg") return new GgPanel(store);
      if (options.name === "corners") return new CornersPanel(store);
      if (options.name === "readouts") return new ReadoutsPanel(store);
      return new TracePanel(store);
    },
    createRightHeaderActionComponent: (group): IHeaderActionsRenderer => {
      const button = el("button", {
        className: "group-action",
        textContent: "Pop out",
        title: "Move this group to its own window",
      });
      return {
        element: button,
        init: () => {
          button.onclick = () => void dock.addPopoutGroup(group);
        },
        dispose: () => {},
      };
    },
  });

  const below = () => (dock.activeGroup ? { referenceGroup: dock.activeGroup, direction: "below" as const } : undefined);
  const addTraces = (channels: string[]) =>
    dock.addPanel({
      id: `traces-${newId()}`,
      component: "traces",
      title: "Traces",
      params: { channels },
      position: below(),
    });
  const addReadouts = () =>
    dock.addPanel({
      id: `readouts-${newId()}`,
      component: "readouts",
      title: "Readouts",
      params: { channels: [] },
      position: below(),
    });
  const addMap = () =>
    dock.addPanel({ id: `map-${newId()}`, component: "map", title: "Track map", position: { direction: "right" } });
  const addGg = () =>
    dock.addPanel({ id: `gg-${newId()}`, component: "gg", title: "g-g", position: { direction: "right" } });
  const addCorners = () =>
    dock.addPanel({ id: `corners-${newId()}`, component: "corners", title: "Corners", position: below() });
  const addSingleton = (id: "camera" | "session", title: string) => {
    const existing = dock.getPanel(id);
    if (existing) {
      existing.api.setActive();
      return;
    }
    dock.addPanel({ id, component: id, title, renderer: "always", position: { direction: "right" } });
  };

  const buildPreset = (preset: Preset) => {
    dock.clear();
    const known = new Set(store.channels.map((c) => c.name));
    const pick = (...names: string[]) => names.filter((n) => known.has(n));
    const traces = (id: string, title: string, channels: string[], position?: AddPanelPositionOptions) =>
      dock.addPanel({ id, component: "traces", title, params: { channels }, position });
    if (preset === "blank") {
      traces("traces-first", "Traces", []);
      return;
    }
    if (preset === "lap") {
      const speed = traces("traces-speed", "Speed", pick("position.speed", "lap.delta"));
      const driver = traces("traces-driver", "Driver", pick("car.throttle_pos", "car.brake_pedal_switch", "car.gear"), {
        referencePanel: speed,
        direction: "below",
      });
      const engine = traces("traces-engine", "Engine", pick("car.rpm"), {
        referencePanel: driver,
        direction: "below",
      });
      dock.addPanel({
        id: "corners-lap",
        component: "corners",
        title: "Corners",
        position: { referencePanel: engine, direction: "below" },
      });
      const map = dock.addPanel({
        id: "map-lap",
        component: "map",
        title: "Track map",
        position: { direction: "right" },
        initialWidth: 440,
      });
      dock.addPanel({
        id: "gg-lap",
        component: "gg",
        title: "g-g",
        position: { referencePanel: map, direction: "below" },
      });
      return;
    }
    const engine = traces("traces-engine", "Engine", pick("car.rpm", "car.throttle_pos", "car.accel_pedal_pos"));
    traces("traces-motion", "Speed and g", pick("position.speed", "car.vehicle_speed", "car.accel_x", "car.accel_y"), {
      referencePanel: engine,
      direction: "below",
    });
    const camera = dock.addPanel({
      id: "camera",
      component: "camera",
      title: "Car camera",
      renderer: "always",
      position: { referencePanel: engine, direction: "right" },
      initialWidth: 460,
    });
    dock.addPanel({
      id: "session",
      component: "session",
      title: "Session control",
      renderer: "always",
      position: { referencePanel: camera, direction: "below" },
    });
  };

  /** Put a worksheet's panels as they started: its own list, or its preset. */
  const buildSheet = (sheet: Sheet) => {
    if (!sheet.panels?.length) {
      buildPreset(sheet.preset);
      return;
    }
    dock.clear();
    const known = new Set(store.channels.map((c) => c.name));
    for (const spec of sheet.panels) {
      const against = spec.below ?? spec.right;
      dock.addPanel({
        id: spec.id,
        component: spec.component,
        title: spec.title,
        // A car without a channel gets the panel without it.
        params: { channels: (spec.channels ?? []).filter((name) => known.has(name)) },
        // Another page in a frame would reload each time its tab was shown.
        renderer: spec.component === "camera" || spec.component === "session" ? "always" : undefined,
        position: against ? { referencePanel: against, direction: spec.below ? "below" : "right" } : undefined,
        initialWidth: spec.width && Math.round(spec.width * dock.width),
        initialHeight: spec.height && Math.round(spec.height * dock.height),
      });
    }
  };

  // ---- the active worksheet's view ----------------------------------------

  const lapChoice: { session: string; lap: number | null; ref: number | "fastest" | null; axis: Axis } = {
    session: sessions[0]?.id ?? "",
    lap: null,
    ref: "fastest",
    axis: "distance",
  };
  let lapList: LapInfo[] = [];
  let liveSpan = 60_000;
  /** What a lap being driven is drawn against. */
  let liveReference: LiveReference = "fastest";
  /** The session a reference lap was chosen from by number. */
  let liveReferenceSession = "";
  let applying = 0;
  let controlsStale = true;

  const fastestClean = (laps: LapInfo[]): LapInfo | null => {
    let best: LapInfo | null = null;
    for (const lap of laps) {
      if (!lap.clean || lap.time_s === null) continue;
      if (!best || lap.time_s < best.time_s!) best = lap;
    }
    return best;
  };

  // For each track, a whole lap that says where it goes. Any clean one does.
  const wholeLaps = new Map<string, { session: string; lap: LapInfo }>();
  let framesAsked = { track: "", at: -Infinity };
  let frameTurn = 0;
  const showFrame = async (session: SessionInfo | null, laps: LapInfo[]) => {
    const turn = ++frameTurn;
    const track = session?.track ?? "";
    let frame = wholeLaps.get(track) ?? null;
    if (session && track && !frame) {
      const own = fastestClean(laps);
      if (own) frame = { session: session.id, lap: own };
      else if (framesAsked.track !== track || performance.now() - framesAsked.at > LAPS_FRESH_MS) {
        framesAsked = { track, at: performance.now() };
        for (const other of sessions.filter((s) => s.track === track && s.id !== session.id)) {
          const lap = fastestClean(await lapsOf(other.id));
          if (lap) frame = { session: other.id, lap };
          if (frame) break;
        }
      }
      if (frame) wholeLaps.set(track, frame);
    }
    if (turn !== frameTurn) return;
    store.setFrame(frame?.session ?? "", frame?.lap ?? null);
  };

  const applyLapChoice = async () => {
    const turn = ++applying;
    // The view changes kind at once; the laps follow when their list is here.
    if (store.kind !== "lap") store.showLaps(lapChoice.session, null, null, lapChoice.axis);
    feed.sendMode();
    if (!sessions.some((s) => s.id === lapChoice.session)) lapChoice.session = sessions[0]?.id ?? "";
    const track = sessions.find((s) => s.id === lapChoice.session)?.track ?? null;
    const [laps, sections] = await Promise.all([
      lapChoice.session ? lapsOf(lapChoice.session) : Promise.resolve([]),
      sectionsOf(track),
    ]);
    if (turn !== applying) return;
    store.sections = sections;
    lapList = laps;
    let lap = laps.find((l) => l.lap === lapChoice.lap) ?? null;
    if (!lap) {
      // The newest clean lap, or failing that the newest lap of any kind.
      lap = [...laps].reverse().find((l) => l.clean) ?? laps[laps.length - 1] ?? null;
      lapChoice.lap = lap?.lap ?? null;
    }
    let reference: LapInfo | null = null;
    if (lapChoice.ref === "fastest") reference = fastestClean(laps);
    else if (lapChoice.ref !== null) reference = laps.find((l) => l.lap === lapChoice.ref) ?? null;
    if (reference && lap && reference.lap === lap.lap) reference = null;
    store.showLaps(lapChoice.session, lap, reference, lapChoice.axis);
    void showFrame(sessions.find((s) => s.id === lapChoice.session) ?? null, laps);
    controlsStale = true;
  };

  const applyView = (view: ViewState) => {
    applying++;
    if (view.kind === "live") {
      liveSpan = view.span;
      liveReference = view.ref === undefined ? "fastest" : view.ref;
      liveReferenceSession = "";
      store.setLiveAxis(view.axis ?? "time");
      store.goLive(liveSpan);
      feed.sendMode();
    } else if (view.kind === "range") {
      store.showRange(view.from, view.to);
      feed.sendMode();
    } else {
      Object.assign(lapChoice, { session: view.session, lap: view.lap, ref: view.ref, axis: view.axis });
      // Leave whatever was shown before: a lap from another worksheet is not this one's.
      store.showLaps(lapChoice.session, null, null, lapChoice.axis);
      void applyLapChoice();
    }
    controlsStale = true;
  };

  const currentView = (): ViewState => {
    if (store.kind === "live") return { kind: "live", span: store.liveSpan, axis: store.liveAxis, ref: liveReference };
    if (store.kind === "range") return { kind: "range", from: store.end - store.span, to: store.end };
    return { kind: "lap", ...lapChoice };
  };

  // ---- worksheets ---------------------------------------------------------

  // Each worksheet's signature as last saved on the pit, in saved order.
  let savedSignatures = new Map<string, string>();
  let dirty = false;
  let notice = "";
  let noticeUntil = 0;
  const say = (text: string) => {
    notice = text;
    noticeUntil = performance.now() + 6000;
  };

  const saveActive = () => {
    const sheet = workbook.sheets.find((s) => s.id === workbook.active);
    if (!sheet) return;
    sheet.layout = dock.toJSON();
    sheet.view = currentView();
  };
  /** Work out whether there are unsaved changes, and keep them across a reload. */
  const persist = () => {
    if (!workbook.id) return;
    const now = workbook.sheets.map(sheetSignature).join("\n");
    const saved = [...savedSignatures.values()].join("\n");
    dirty = now !== saved;
    try {
      if (dirty) sessionStorage.setItem(DRAFT_KEY + workbook.id, JSON.stringify(workbook));
      else sessionStorage.removeItem(DRAFT_KEY + workbook.id);
    } catch (error) {
      console.warn("draft not kept", error);
    }
    renderWorkbookBar();
  };

  const openSheet = (sheet: Sheet) => {
    workbook.active = sheet.id;
    const untouched = sheet.layout === null;
    dock.clear();
    applyView(sheet.view);
    try {
      if (sheet.layout) dock.fromJSON(sheet.layout as Parameters<DockviewApi["fromJSON"]>[0]);
      else buildSheet(sheet);
    } catch (error) {
      console.warn("saved layout rejected", error);
      buildSheet(sheet);
    }
    if (untouched && savedSignatures.has(sheet.id)) {
      // A worksheet saved without a layout is its preset: building it is not a change.
      sheet.layout = dock.toJSON();
      savedSignatures.set(sheet.id, sheetSignature(sheet));
    }
    renderTabs();
  };

  // ---- workbooks ----------------------------------------------------------

  let workbookList: WorkbookEntry[] = [];
  const refreshList = async () => {
    try {
      const body = (await fetch("/api/workbooks").then((r) => r.json())) as { workbooks: WorkbookEntry[] };
      workbookList = body.workbooks;
    } catch (error) {
      console.warn(error);
    }
  };

  /** Open a workbook from the pit, with this tab's unsaved changes to it if there are any. */
  const openWorkbook = async (id: string, discardDraft = false): Promise<void> => {
    if (workbook.id) {
      saveActive();
      if (!discardDraft) persist();
    }
    let saved = await fetchWorkbook(id);
    if (!saved && id !== DEFAULT_WORKBOOK) {
      say("That workbook is no longer on the pit; opened the default");
      id = DEFAULT_WORKBOOK;
      saved = await fetchWorkbook(id);
    }
    if (!saved) {
      // The pit cannot be asked: start from the built-in worksheets, unsaved.
      saved = {
        id: DEFAULT_WORKBOOK,
        name: "Default",
        readonly: true,
        active: "live",
        sheets: [{ id: "live", name: "Live", preset: "live", view: { kind: "live", span: 60_000 }, layout: null }],
      };
    }
    savedSignatures = new Map(saved.sheets.map((sheet) => [sheet.id, sheetSignature(sheet)]));
    let opened = saved;
    if (discardDraft) sessionStorage.removeItem(DRAFT_KEY + id);
    try {
      let draft = sessionStorage.getItem(DRAFT_KEY + id);
      if (!draft && id === DEFAULT_WORKBOOK) {
        // Worksheets from before workbooks existed: carry them over once, as unsaved changes.
        draft = localStorage.getItem(LEGACY_KEY);
        localStorage.removeItem(LEGACY_KEY);
      }
      const parsed = draft ? (JSON.parse(draft) as Workbook) : null;
      if (parsed && Array.isArray(parsed.sheets) && parsed.sheets.length > 0) {
        opened = { ...saved, sheets: parsed.sheets, active: parsed.active };
        if (!opened.sheets.some((sheet) => sheet.id === opened.active)) opened.active = opened.sheets[0].id;
      }
    } catch (error) {
      console.warn("draft rejected", error);
    }
    workbook = opened;
    localStorage.setItem(OPEN_KEY, workbook.id);
    openSheet(activeSheet());
    saveActive();
    persist();
  };

  const saveWorkbook = async (id: string, name: string) => {
    saveActive();
    try {
      await feed.request({
        op: "workbook.save",
        id,
        document: { name, active: workbook.active, sheets: workbook.sheets },
      });
    } catch (error) {
      say(`Not saved: ${(error as Error).message}`);
      return;
    }
    if (id !== workbook.id) sessionStorage.removeItem(DRAFT_KEY + workbook.id);
    workbook = { ...workbook, id, name, readonly: false };
    savedSignatures = new Map(workbook.sheets.map((sheet) => [sheet.id, sheetSignature(sheet)]));
    localStorage.setItem(OPEN_KEY, id);
    say(`Saved "${name}" on the pit`);
    await refreshList();
    persist();
  };

  const workbookSelect = el("select", { title: "Workbook: a saved set of worksheets" });
  const saveButton = el("button", { textContent: "Save", title: "Save this workbook on the pit for every screen" });
  const saveAsButton = el("button", { textContent: "Save as", title: "Save a copy under a new name" });
  const revertButton = el("button", { textContent: "Revert", title: "Drop unsaved changes" });
  const deleteButton = el("button", { textContent: "Delete", title: "Delete this workbook from the pit" });
  const nameInput = el("input", { placeholder: "Name for the copy", maxLength: 60, hidden: true });
  const workbookBar = el(
    "div",
    { className: "workbook" },
    el("label", {}, "Workbook"),
    workbookSelect,
    saveButton,
    saveAsButton,
    nameInput,
    revertButton,
    deleteButton,
  );
  let deleteAsked = 0;
  const renderWorkbookBar = () => {
    const entries = workbookList.some((w) => w.id === workbook.id)
      ? workbookList
      : [...workbookList, { id: workbook.id, name: workbook.name, readonly: workbook.readonly }];
    const wanted = entries.map((w) => `${w.id}\t${w.name}${w.id === workbook.id && dirty ? " •" : ""}`).join("\n");
    if (workbookSelect.dataset.shown !== wanted) {
      workbookSelect.dataset.shown = wanted;
      workbookSelect.replaceChildren(
        ...entries.map((w) =>
          el("option", { value: w.id, textContent: `${w.name}${w.id === workbook.id && dirty ? " •" : ""}` }),
        ),
      );
    }
    // Only when it differs: this runs every two seconds, and must leave an
    // open list alone.
    if (workbookSelect.value !== workbook.id) workbookSelect.value = workbook.id;
    saveButton.disabled = workbook.readonly || !dirty;
    saveButton.classList.toggle("on", dirty && !workbook.readonly);
    saveButton.title = workbook.readonly
      ? "This workbook ships with openlaps and cannot be changed: use Save as"
      : "Save this workbook on the pit for every screen";
    saveAsButton.classList.toggle("on", dirty && workbook.readonly);
    revertButton.disabled = !dirty;
    deleteButton.disabled = workbook.readonly;
    const asking = performance.now() < deleteAsked;
    deleteButton.textContent = asking ? "Delete for everyone?" : "Delete";
    deleteButton.classList.toggle("asking", asking);
  };
  workbookSelect.onchange = () => void openWorkbook(workbookSelect.value);
  saveButton.onclick = () => void saveWorkbook(workbook.id, workbook.name);
  saveAsButton.onclick = () => {
    nameInput.hidden = false;
    nameInput.value = workbook.readonly ? "" : `${workbook.name} copy`;
    nameInput.focus();
    nameInput.select();
  };
  nameInput.onkeydown = (event) => {
    if (event.key === "Escape") nameInput.hidden = true;
    if (event.key !== "Enter") return;
    const name = nameInput.value.trim();
    if (!name) return;
    nameInput.hidden = true;
    void saveWorkbook(slug(name), name);
  };
  nameInput.onblur = () => {
    nameInput.hidden = true;
  };
  revertButton.onclick = () => void openWorkbook(workbook.id, true);
  deleteButton.onclick = async () => {
    if (performance.now() >= deleteAsked) {
      deleteAsked = performance.now() + 4000;
      renderWorkbookBar();
      setTimeout(renderWorkbookBar, 4100);
      return;
    }
    deleteAsked = 0;
    const gone = workbook;
    try {
      await feed.request({ op: "workbook.delete", id: gone.id });
    } catch (error) {
      say(`Not deleted: ${(error as Error).message}`);
      return;
    }
    sessionStorage.removeItem(DRAFT_KEY + gone.id);
    say(`Deleted "${gone.name}"`);
    await refreshList();
    await openWorkbook(DEFAULT_WORKBOOK, true);
  };

  const switchTo = (id: string) => {
    if (id === workbook.active) return;
    saveActive();
    openSheet(workbook.sheets.find((s) => s.id === id)!);
    persist();
  };

  const tabs = el("div", { className: "tabs" });
  let confirming = "";
  const renderTabs = () => {
    tabs.replaceChildren();
    for (const sheet of workbook.sheets) {
      const active = sheet.id === workbook.active;
      const label = el("span", { textContent: sheet.name });
      const tab = el("div", { className: active ? "tab on" : "tab", title: "Double-click to rename" }, label);
      tab.onclick = () => switchTo(sheet.id);
      tab.ondblclick = () => {
        const input = el("input", { value: sheet.name, maxLength: 40 });
        const commit = () => {
          sheet.name = input.value.trim() || sheet.name;
          persist();
          renderTabs();
        };
        input.onblur = commit;
        input.onkeydown = (event) => {
          if (event.key === "Enter") input.blur();
          if (event.key === "Escape") {
            input.value = sheet.name;
            input.blur();
          }
        };
        input.onclick = (event) => event.stopPropagation();
        label.replaceWith(input);
        input.select();
      };
      if (active && workbook.sheets.length > 1) {
        const asking = confirming === sheet.id;
        const remove = el("button", {
          className: asking ? "tab-remove asking" : "tab-remove",
          textContent: asking ? "Delete?" : "×",
          title: "Delete this worksheet",
        });
        remove.onclick = (event) => {
          event.stopPropagation();
          if (confirming !== sheet.id) {
            confirming = sheet.id;
            renderTabs();
            setTimeout(() => {
              if (confirming === sheet.id) {
                confirming = "";
                renderTabs();
              }
            }, 3000);
            return;
          }
          confirming = "";
          const index = workbook.sheets.indexOf(sheet);
          workbook.sheets.splice(index, 1);
          openSheet(workbook.sheets[Math.max(index - 1, 0)]);
          persist();
        };
        tab.append(remove);
      }
      tabs.append(tab);
    }
    const add = el("button", { className: "tab-add", textContent: "+ Worksheet", title: "Add a worksheet" });
    add.onclick = () => {
      saveActive();
      const sheet: Sheet = {
        id: newId(),
        name: `Worksheet ${workbook.sheets.length + 1}`,
        preset: "blank",
        view: { kind: "live", span: 60_000 },
        layout: null,
      };
      workbook.sheets.push(sheet);
      openSheet(sheet);
      persist();
    };
    tabs.append(add);
  };

  // ---- toolbar ------------------------------------------------------------

  const kindButtons: [ViewState["kind"], HTMLButtonElement][] = [
    ["live", el("button", { textContent: "Live", title: "Follow the car, or replay a past time" })],
    ["range", el("button", { textContent: "Time range", title: "A fixed stretch of time" })],
    ["lap", el("button", { textContent: "Lap", title: "One lap, by distance or by time, against a reference lap" })],
  ];
  for (const [kind, button] of kindButtons) {
    button.onclick = () => {
      if (store.kind === kind) return;
      if (kind === "live") {
        applyView({ kind: "live", span: liveSpan, axis: store.liveAxis, ref: liveReference });
      } else if (kind === "range") {
        // Keep looking at what was on screen: the lap, or the live window.
        const lap = store.kind === "lap" ? store.laps[0] : null;
        const to = lap ? lap.info.end_ms : store.viewEnd();
        const from = lap ? lap.info.start_ms : to - store.span;
        applyView({ kind: "range", from, to });
      } else {
        // The session on screen, and the lap being driven in it.
        const session = shownSession();
        if (session && session.id !== lapChoice.session) {
          lapChoice.session = session.id;
          lapChoice.lap = null;
          if (lapChoice.ref !== null) lapChoice.ref = "fastest";
        }
        if (session && store.kind === "live" && session.id === replayLaps.session) {
          lapChoice.lap = lapAt(replayLaps.laps, store.clock())?.lap ?? lapChoice.lap;
        }
        applyView({ kind: "lap", ...lapChoice });
      }
    };
  }

  // The session, whichever kind of view it is seen in.
  const sessionSelect = el("select", { className: "session" });
  const sessionGroup = el("div", { className: "group" }, el("label", {}, "Session"), sessionSelect);

  /** The session on screen: replayed, holding the range, or holding the lap. Null for the car as it runs. */
  const shownSession = (): SessionInfo | null => {
    if (store.kind === "lap") return sessions.find((s) => s.id === lapChoice.session) ?? null;
    if (store.kind === "range") return sessionAt(sessions, store.end - store.span, store.end);
    return store.mode === "live" ? null : sessionAt(sessions, store.clock());
  };

  const renderSessions = () => {
    const entries: [string, string][] = sessions.map((s) => [s.id, describeSession(s, sessions)]);
    const shown = shownSession();
    let value = shown?.id ?? "";
    if (store.kind === "live") {
      entries.unshift([CAR_NOW, "Car now"]);
      if (store.mode === "live") value = CAR_NOW;
    }
    // Something other than a session is on screen: say so, or the list would name one.
    if (!value) entries.unshift(["", sessions.length === 0 ? "No sessions" : "Outside a session"]);
    const wanted = JSON.stringify(entries);
    if (sessionSelect.dataset.shown !== wanted) {
      sessionSelect.dataset.shown = wanted;
      sessionSelect.replaceChildren(...entries.map(([id, text]) => el("option", { value: id, textContent: text })));
    }
    if (sessionSelect.value !== value) sessionSelect.value = value;
    sessionSelect.title =
      store.kind === "live"
        ? "Follow the car, or replay a session from its start"
        : store.kind === "range"
          ? "Show a whole session"
          : "The session to take the lap from";
  };

  let sessionsAt = performance.now();
  /** Ask again for the sessions, so one that starts while the page is open is offered. */
  const refreshSessions = async () => {
    if (performance.now() - sessionsAt < SESSIONS_FRESH_MS) return;
    sessionsAt = performance.now();
    const found = await fetchSessions();
    if (!found) return;
    const had = sessions.length > 0;
    sessions = found;
    renderSessions();
    // A lap view opened before there was a session has been waiting for one.
    if (!had && found.length > 0 && store.kind === "lap") void applyLapChoice();
  };

  sessionSelect.onchange = () => {
    const session = sessions.find((s) => s.id === sessionSelect.value);
    // Its value follows the replay again as soon as it is not in use.
    sessionSelect.blur();
    if (store.kind === "live") {
      if (session) replayFrom(session.start_ms);
      else followCar();
    } else if (!session) {
      return;
    } else if (store.kind === "range") {
      store.showRange(session.start_ms, session.end_ms);
    } else {
      lapChoice.session = session.id;
      lapChoice.lap = null;
      if (lapChoice.ref !== null) lapChoice.ref = "fastest";
      void applyLapChoice();
    }
    refresh();
  };

  // Live.
  const remembered = JSON.parse(localStorage.getItem(REPLAY_KEY) ?? "{}") as { from?: number; rate?: number };
  const liveButton = el("button", { textContent: "Now", title: "Follow the car as data arrives" });
  const fromInput = el("input", {
    type: "datetime-local",
    step: "1",
    value: toLocalInput(remembered.from ?? (info.stream_last_ms ?? info.server_ms) - 600_000),
    title: "Replay from this time (local)",
  });
  const rateSelect = el("select", { title: "Replay speed" });
  for (const rate of info.replay_rates) rateSelect.append(el("option", { value: String(rate), textContent: `${rate}×` }));
  rateSelect.value = String(remembered.rate ?? 1);
  const replayButton = el("button", { textContent: "Replay" });
  const pauseButton = el("button", { textContent: "Pause" });
  const followButton = el("button", { textContent: "Follow", title: "Keep the newest data at the right edge" });
  const spanButtons = SPANS.map(([label, ms]) => {
    const button = el("button", { textContent: label });
    button.onclick = () => {
      store.span = liveSpan = ms;
    };
    return button;
  });
  const followCar = () => {
    store.goLive();
    feed.sendMode();
  };
  const replayFrom = (from: number) => {
    const rate = Number(rateSelect.value);
    fromInput.value = toLocalInput(from);
    localStorage.setItem(REPLAY_KEY, JSON.stringify({ from, rate }));
    store.startReplay(from, rate);
    feed.sendMode();
  };
  liveButton.onclick = followCar;
  replayButton.onclick = () => {
    const from = new Date(fromInput.value).getTime();
    if (!Number.isNaN(from)) replayFrom(from);
  };

  // Where in the session the replay is, and where else it can go.
  const replayLapSelect = el("select", { title: "The lap being replayed. Choose a stint or a lap to replay from it" });
  const replayLapGroup = el("div", { className: "group" }, el("label", {}, "Lap"), replayLapSelect);
  const replayLaps = { session: "", count: -1, laps: [] as LapInfo[], askedAt: -Infinity };
  const updateReplayLaps = async (session: SessionInfo, fresh = false) => {
    // Its laps are asked for once, and again when the session has more of them.
    if (!fresh && replayLaps.session === session.id && replayLaps.count === session.laps) return;
    if (performance.now() - replayLaps.askedAt < 5_000 && replayLaps.session === session.id) return;
    if (replayLaps.session !== session.id) Object.assign(replayLaps, { session: session.id, count: -1, laps: [] });
    replayLaps.askedAt = performance.now();
    renderReplayLaps();
    const laps = await lapsOf(session.id, fresh);
    if (replayLaps.session !== session.id || laps.length === 0) return;
    replayLaps.count = session.laps;
    replayLaps.laps = laps;
    renderReplayLaps();
  };
  const renderReplayLaps = () => {
    const { laps } = replayLaps;
    const option = (lap: LapInfo, text: string) => el("option", { value: String(lap.start_ms), textContent: text });
    const between = el("option", { value: "", textContent: laps.length === 0 ? "Loading laps" : "Between laps" });
    between.disabled = true;
    replayLapSelect.replaceChildren(
      between,
      el(
        "optgroup",
        { label: "Stints" },
        ...stintsOf(laps).map((s) => {
          const entry = option(s.lap, `Stint ${s.number}${s.driver ? ` · ${s.driver}` : ""} · from lap ${s.lap.lap}`);
          // So that the lap itself, not its stint, is what a value selects.
          entry.value = `stint ${entry.value}`;
          return entry;
        }),
      ),
      el("optgroup", { label: "Laps" }, ...laps.map((lap) => option(lap, describeLap(lap)))),
    );
    followReplayLap();
  };
  /** Show the lap being replayed, unless the list is in use. */
  const followReplayLap = () => {
    if (document.activeElement === replayLapSelect) return;
    const lap = lapAt(replayLaps.laps, store.clock());
    const value = lap ? String(lap.start_ms) : "";
    if (replayLapSelect.value !== value) replayLapSelect.value = value;
  };
  replayLapSelect.onchange = () => {
    const from = Number(replayLapSelect.value.replace("stint ", ""));
    replayLapSelect.blur();
    if (from > 0) replayFrom(from);
  };
  pauseButton.onclick = () => {
    if (store.mode === "replay") store.pause();
    else if (store.mode === "paused") store.startReplay(store.clock(), Number(rateSelect.value), true);
    feed.sendMode();
  };
  rateSelect.onchange = () => {
    if (store.mode !== "replay") return;
    store.startReplay(store.clock(), Number(rateSelect.value), true);
    feed.sendMode();
  };
  followButton.onclick = () => {
    store.follow = true;
  };

  // The lap being driven, against a reference lap.
  const liveAxisButtons: [Axis, HTMLButtonElement][] = [
    ["time", el("button", { textContent: "Time", title: "Draw against the clock" })],
    [
      "distance",
      el("button", { textContent: "Distance", title: "Draw each lap by distance as it is driven, against a reference lap" }),
    ],
  ];
  for (const [axis, button] of liveAxisButtons) {
    button.onclick = () => {
      store.setLiveAxis(axis);
      updateLiveReference();
    };
  }
  const liveRefSelect = el("select", { title: "The lap to draw the one being driven against" });
  const liveFitButton = el("button", { textContent: "Whole lap", title: "Show the whole lap" });
  liveFitButton.onclick = () => store.fit();
  liveRefSelect.onchange = () => {
    const value = liveRefSelect.value;
    liveReference = value === "" ? null : value === "fastest" || value === "previous" ? value : Number(value);
    liveReferenceSession = replayLaps.session;
    liveRefSelect.blur();
    updateLiveReference();
  };
  const renderLiveReference = (laps: LapInfo[], found: LapInfo | null) => {
    if (document.activeElement === liveRefSelect) return;
    const rule = (name: LiveReference, text: string) =>
      liveReference === name && found ? `${text} (${describeLap(found)})` : text;
    const wanted = `${replayLaps.session}|${laps.length}|${liveReference}|${found?.lap}`;
    if (liveRefSelect.dataset.shown !== wanted) {
      liveRefSelect.dataset.shown = wanted;
      liveRefSelect.replaceChildren(
        el("option", { value: "", textContent: "None" }),
        el("option", { value: "fastest", textContent: rule("fastest", "Fastest clean lap so far") }),
        el("option", { value: "previous", textContent: rule("previous", "Previous lap") }),
        ...[...laps].reverse().map((lap) => el("option", { value: String(lap.lap), textContent: describeLap(lap) })),
      );
    }
    const value = liveReference === null ? "" : String(liveReference);
    if (liveRefSelect.value !== value) liveRefSelect.value = value;
  };
  let crossing = { start: NaN, seen: 0, asked: 0 };
  /** Settle which lap the one being driven is drawn against. Called each second, and at each crossing. */
  const updateLiveReference = () => {
    if (!store.onLiveLap) return;
    const now = performance.now();
    const start = store.live.start;
    if (!Object.is(crossing.start, start)) crossing = { start, seen: now, asked: now };
    const session = sessionAt(sessions, store.clock());
    if (!session) {
      store.setLiveReference("", null);
      store.liveNumber = null;
      store.referenceNote = "No reference lap: not in a session";
      store.sections = [];
      renderLiveReference([], null);
      return;
    }
    // The lap that has just ended is on its way to the database.
    const newest = replayLaps.laps[replayLaps.laps.length - 1];
    const awaited =
      store.mode === "live" &&
      replayLaps.session === session.id &&
      (!newest || newest.end_ms < start - 1_500) &&
      now - crossing.seen < NEW_LAP_WAIT_MS &&
      now - crossing.asked > NEW_LAP_POLL_MS;
    if (awaited) crossing.asked = now;
    void updateReplayLaps(session, awaited);
    const laps = replayLaps.session === session.id ? replayLaps.laps : [];
    if (typeof liveReference === "number" && liveReferenceSession !== session.id) {
      // A lap number means nothing in another session.
      if (liveReferenceSession) liveReference = "fastest";
      liveReferenceSession = session.id;
    }
    const found = referenceLap(laps, liveReference, Number.isNaN(start) ? store.clock() : start);
    store.setLiveReference(session.id, found);
    const number = lapNumberFrom(laps, start);
    // The in lap was counted at the pit entry.
    store.liveNumber = number !== null && store.live.phase === "out" ? number + 1 : number;
    void showFrame(session, laps);
    store.referenceNote =
      liveReference === null || found || laps.length === 0
        ? ""
        : liveReference === "previous"
          ? "No lap to compare with yet"
          : "No clean lap yet";
    renderLiveReference(laps, found);
    void sectionsOf(session.track).then((sections) => {
      if (store.onLiveLap && sessionAt(sessions, store.clock())?.id === session.id) store.sections = sections;
    });
  };
  const windowGroup = el("div", { className: "group" }, el("label", {}, "Window"), ...spanButtons, followButton);
  const liveReferenceGroup = el("div", { className: "group" }, el("label", {}, "Reference"), liveRefSelect, liveFitButton);
  const liveGroups = [
    el("div", { className: "group" }, liveButton),
    replayLapGroup,
    el("div", { className: "group" }, rateSelect, pauseButton),
    el("div", { className: "group" }, el("label", {}, "Replay from"), fromInput, replayButton),
    el("div", { className: "group" }, el("label", {}, "Axis"), ...liveAxisButtons.map(([, b]) => b)),
    windowGroup,
    liveReferenceGroup,
  ];

  // Time range.
  const rangeFrom = el("input", { type: "datetime-local", step: "1", title: "Start of the range (local)" });
  const rangeTo = el("input", { type: "datetime-local", step: "1", title: "End of the range (local)" });
  const wholeSession = el("button", { textContent: "Whole session", title: "Show all of the session on screen" });
  const applyRange = () => {
    const from = new Date(rangeFrom.value).getTime();
    const to = new Date(rangeTo.value).getTime();
    if (Number.isNaN(from) || Number.isNaN(to) || to <= from) return;
    store.showRange(from, to);
  };
  rangeFrom.onchange = applyRange;
  rangeTo.onchange = applyRange;
  wholeSession.onclick = () => {
    const session = shownSession();
    if (session) store.showRange(session.start_ms, session.end_ms);
  };
  const rangeGroups = [
    el("div", { className: "group" }, el("label", {}, "From"), rangeFrom, el("label", {}, "to"), rangeTo),
    el("div", { className: "group" }, wholeSession),
  ];

  // Lap.
  const lapSelect = el("select", { title: "The lap to look at" });
  const refSelect = el("select", { title: "The lap drawn behind it for comparison" });
  const previousLap = el("button", { textContent: "◀", title: "Previous lap" });
  const nextLap = el("button", { textContent: "▶", title: "Next lap" });
  const axisButtons: [Axis, HTMLButtonElement][] = [
    ["distance", el("button", { textContent: "Distance", title: "Draw against distance around the lap" })],
    ["time", el("button", { textContent: "Time", title: "Draw against time into the lap" })],
  ];
  const fitButton = el("button", { textContent: "Whole lap", title: "Show the whole lap" });
  lapSelect.onchange = () => {
    lapChoice.lap = Number(lapSelect.value);
    void applyLapChoice();
  };
  refSelect.onchange = () => {
    lapChoice.ref = refSelect.value === "" ? null : refSelect.value === "fastest" ? "fastest" : Number(refSelect.value);
    void applyLapChoice();
  };
  const stepLap = (by: number) => {
    const index = lapList.findIndex((l) => l.lap === lapChoice.lap);
    const next = lapList[index + by];
    if (index < 0 || !next) return;
    lapChoice.lap = next.lap;
    void applyLapChoice();
  };
  previousLap.onclick = () => stepLap(-1);
  nextLap.onclick = () => stepLap(1);
  for (const [axis, button] of axisButtons) {
    button.onclick = () => {
      lapChoice.axis = axis;
      store.setAxis(axis);
    };
  }
  fitButton.onclick = () => store.fit();
  const lapGroups = [
    el("div", { className: "group" }, el("label", {}, "Lap"), previousLap, lapSelect, nextLap),
    el("div", { className: "group" }, el("label", {}, "Reference"), refSelect),
    el("div", { className: "group" }, el("label", {}, "Axis"), ...axisButtons.map(([, b]) => b), fitButton),
  ];

  /** Rebuild the lap pickers after the lap list or the choice changed. */
  const renderLapControls = () => {
    lapSelect.replaceChildren();
    refSelect.replaceChildren(
      el("option", { value: "", textContent: "None" }),
      el("option", { value: "fastest", textContent: "Fastest clean lap" }),
    );
    if (lapList.length === 0) lapSelect.append(el("option", { value: "", textContent: "No laps" }));
    // Newest first: the lap just driven is the one most often wanted.
    for (const lap of [...lapList].reverse()) {
      lapSelect.append(el("option", { value: String(lap.lap), textContent: describeLap(lap) }));
      refSelect.append(el("option", { value: String(lap.lap), textContent: describeLap(lap) }));
    }
    lapSelect.value = lapChoice.lap === null ? "" : String(lapChoice.lap);
    refSelect.value = lapChoice.ref === null ? "" : String(lapChoice.ref);
  };

  const dot = el("span", { className: "dot" });
  const statusText = el("span");
  const statusButton = el(
    "button",
    { className: "status-button", title: "Show data rate and drawing figures" },
    dot,
    statusText,
  );
  const figure = (label: string) => {
    const value = el("dd");
    return { value, nodes: [el("dt", {}, label), value] };
  };
  const rateFigure = figure("Samples");
  const drawFigure = figure("Drawing");
  const fpsFigure = figure("Frame rate");
  const historyFigure = figure("History");
  const statusFull = el("div", { className: "status-full" });
  dropFrom(
    statusButton,
    el(
      "div",
      { className: "status-details" },
      statusFull,
      el("dl", {}, ...[rateFigure, drawFigure, fpsFigure, historyFigure].flatMap((f) => f.nodes)),
    ),
  );

  document.getElementById("sheets")!.append(
    el("div", { className: "title" }, "Workbench ", el("span", {}, info.vehicle)),
    workbookBar,
    el(
      "div",
      { className: "tabs-and-status" },
      tabs,
      el(
        "div",
        { className: "status" },
        el("div", { className: "status-slot" }, statusButton),
        alertsStrip(info.alerts_url.replace("{host}", location.hostname)),
      ),
    ),
  );
  const panelsButton = el("button", { textContent: "Panels ▾", title: "Add a panel, or reset the layout" });
  const panelsMenu = el("div", { className: "menu" });
  const menuItem = (textContent: string, run: () => void, title = "") =>
    el("button", {
      textContent,
      title,
      onclick: () => {
        panelsMenu.hidePopover();
        run();
      },
    });
  panelsMenu.append(
    el("div", { className: "menu-heading" }, "Add a panel"),
    menuItem("Traces", () => addTraces([])),
    menuItem("Readouts", addReadouts),
    menuItem("Track map", addMap),
    menuItem("g-g", addGg, "Cornering g against braking and acceleration"),
    menuItem("Corners", addCorners, "Each section of the lap against the reference lap"),
    menuItem("Camera", () => addSingleton("camera", "Car camera")),
    menuItem("Session control", () => addSingleton("session", "Session control")),
    el("hr"),
    menuItem("Reset layout", () => buildSheet(activeSheet()), "Put this worksheet's panels back as they started"),
  );
  dropFrom(panelsButton, panelsMenu);
  document.getElementById("toolbar")!.append(
    el("div", { className: "group segmented" }, ...kindButtons.map(([, b]) => b)),
    sessionGroup,
    ...liveGroups,
    ...rangeGroups,
    ...lapGroups,
    el("div", { className: "group panels" }, panelsButton),
  );

  await refreshList();
  await openWorkbook(localStorage.getItem(OPEN_KEY) ?? DEFAULT_WORKBOOK);
  setInterval(() => {
    saveActive();
    persist();
  }, 2000);

  // ---- frame loop and status ----------------------------------------------

  let drawMs = 0;
  let frames = 0;
  const frame = () => {
    const started = performance.now();
    store.ensureHistory();
    if (store.onLiveLap && !Object.is(store.live.start, crossing.start)) updateLiveReference();
    for (const panel of tracePanels) panel.draw();
    for (const panel of mapPanels) panel.draw();
    for (const panel of ggPanels) panel.draw();
    for (const panel of cornerPanels) panel.draw();
    for (const panel of readoutPanels) panel.draw();
    drawMs += (performance.now() - started - drawMs) * 0.05;
    frames++;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  // The car can be sending while every channel on this worksheet is silent.
  let lastBatches = 0;
  let batchAt = -Infinity;
  let lastSamples = 0;
  let lastFrames = 0;
  let lastAt = performance.now();
  let rate = 0;
  let fps = 0;
  const refresh = () => {
    const now = performance.now();
    const seconds = (now - lastAt) / 1000;
    // A refresh that follows a click comes too soon to measure a rate over.
    if (seconds >= 0.5) {
      rate = (store.samplesTotal - lastSamples) / seconds;
      fps = (frames - lastFrames) / seconds;
      lastSamples = store.samplesTotal;
      lastFrames = frames;
      lastAt = now;
    }

    for (const [kind, button] of kindButtons) button.classList.toggle("on", store.kind === kind);
    for (const group of liveGroups) group.hidden = store.kind !== "live";
    for (const group of rangeGroups) group.hidden = store.kind !== "range";
    for (const group of lapGroups) group.hidden = store.kind !== "lap";

    renderSessions();
    void refreshSessions();
    const replayed = store.kind === "live" ? shownSession() : null;
    replayLapGroup.hidden = !replayed;
    if (replayed) {
      void updateReplayLaps(replayed);
      followReplayLap();
    }
    windowGroup.hidden = store.kind !== "live" || store.onLiveLap;
    liveReferenceGroup.hidden = !store.onLiveLap;
    for (const [axis, button] of liveAxisButtons) button.classList.toggle("on", store.liveAxis === axis);
    updateLiveReference();
    wholeSession.disabled = store.kind !== "range" || !shownSession();

    liveButton.classList.toggle("on", store.mode === "live");
    replayButton.classList.toggle("on", store.mode !== "live");
    followButton.classList.toggle("on", store.follow);
    pauseButton.disabled = store.mode === "live";
    pauseButton.textContent = store.mode === "paused" ? "Resume" : "Pause";
    for (const [index, [, ms]] of SPANS.entries()) spanButtons[index].classList.toggle("on", store.span === ms);
    for (const [axis, button] of axisButtons) button.classList.toggle("on", store.axis === axis);

    if (store.kind === "range") {
      // The pickers follow a zoom or a pan, but not while being typed into.
      const focused = document.activeElement;
      if (focused !== rangeFrom) rangeFrom.value = toLocalInput(store.end - store.span);
      if (focused !== rangeTo) rangeTo.value = toLocalInput(store.end);
    }
    if (controlsStale) {
      controlsStale = false;
      renderLapControls();
    }

    if (feed.status.batches !== lastBatches) {
      lastBatches = feed.status.batches;
      batchAt = now;
    }

    let text: string;
    let ok = feed.status.connected && !feed.status.error;
    if (performance.now() < noticeUntil) text = notice;
    else if (store.kind === "range") text = "Time range";
    else if (store.kind === "lap") text = store.laps[0] ? `Lap ${store.laps[0].info.lap}` : "No lap chosen";
    else if (!feed.status.connected) text = "Not connected";
    else if (feed.status.error) text = feed.status.error;
    else if (store.mode === "paused") text = "Replay paused";
    else if (store.mode === "replay") text = `Replay ${store.rate}×`;
    else if (rate > 0) text = "Live";
    else if (now - batchAt < 5_000) text = "Live: nothing from these channels";
    else {
      text = "Live: no data arriving";
      ok = false;
    }
    const lapNote = store.onLiveLap && performance.now() >= noticeUntil ? store.liveNote() : "";
    if (lapNote && ok) text += ` · ${lapNote}`;
    if (store.historyNote === HISTORY_UNAVAILABLE) {
      ok = false;
      if (performance.now() >= noticeUntil) text += " · history unavailable";
    }
    dot.classList.toggle("ok", ok);
    statusText.textContent = text;
    statusFull.textContent = text;
    rateFigure.value.textContent = store.kind === "live" ? `${Math.round(rate).toLocaleString()} per second` : "–";
    drawFigure.value.textContent = `${drawMs.toFixed(1)} ms per frame`;
    fpsFigure.value.textContent = `${Math.round(fps)} per second`;
    historyFigure.value.textContent = store.historyNote || "–";
  };
  setInterval(refresh, 1000);
  // Controls answer a click at once, not at the next second.
  document.getElementById("toolbar")!.addEventListener("click", () => setTimeout(refresh, 0));
  refresh();
}

void main();
