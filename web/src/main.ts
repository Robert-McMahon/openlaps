// The workbench shell: worksheets, a toolbar for the active worksheet's view,
// and a docking area of panels.
//
// A worksheet is a docked layout plus the view its panels share: live, a
// fixed time range, or one lap. The set of worksheets is the workbook, kept
// in this browser's local storage.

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
import { Feed } from "./feed";
import { MapPanel, mapPanels } from "./map";
import { Store, type Axis, type ChannelInfo, type Info, type LapInfo } from "./store";
import { formatLapTime, TracePanel, tracePanels } from "./trace";

const WORKBOOK_KEY = "openlaps.workbench.workbook.v1";
const REPLAY_KEY = "openlaps.workbench.replay.v1";
const LAPS_FRESH_MS = 15_000;
const SPANS: [string, number][] = [
  ["10 s", 10_000],
  ["1 min", 60_000],
  ["5 min", 300_000],
  ["30 min", 1_800_000],
  ["2 h", 7_200_000],
];

type ViewState =
  | { kind: "live"; span: number }
  | { kind: "range"; from: number; to: number }
  | { kind: "lap"; session: string; lap: number | null; ref: number | "fastest" | null; axis: Axis };

type Preset = "live" | "lap" | "blank";

interface Sheet {
  id: string;
  name: string;
  preset: Preset;
  view: ViewState;
  layout: unknown | null;
}

interface Workbook {
  sheets: Sheet[];
  active: string;
}

interface SessionInfo {
  id: string;
  type: string;
  track: string | null;
  start_ms: number;
  end_ms: number;
  laps: number;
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

function defaultWorkbook(): Workbook {
  const live: Sheet = { id: newId(), name: "Live", preset: "live", view: { kind: "live", span: 60_000 }, layout: null };
  const lap: Sheet = {
    id: newId(),
    name: "Lap review",
    preset: "lap",
    view: { kind: "lap", session: "", lap: null, ref: "fastest", axis: "distance" },
    layout: null,
  };
  return { sheets: [live, lap], active: live.id };
}

function loadWorkbook(): Workbook {
  try {
    const saved = JSON.parse(localStorage.getItem(WORKBOOK_KEY) ?? "null") as Workbook | null;
    if (saved && saved.sheets.length > 0 && saved.sheets.some((s) => s.id === saved.active)) return saved;
  } catch (error) {
    console.warn("saved workbook rejected", error);
  }
  return defaultWorkbook();
}

function describeSession(session: SessionInfo): string {
  const day = new Date(session.start_ms).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return `${day} ${session.type}${session.track ? ` · ${session.track}` : ""} · ${session.laps} laps`;
}

function describeLap(lap: LapInfo): string {
  const time = lap.time_s === null ? "–" : formatLapTime(lap.time_s * 1000, 2);
  const kind = lap.kind && lap.kind !== "flying" ? ` · ${lap.kind} lap` : "";
  return `${lap.lap} · ${time}${lap.driver ? ` · ${lap.driver}` : ""}${kind}`;
}

async function main(): Promise<void> {
  const [info, channelList, sessionList] = await Promise.all([
    fetch("/api/info").then((r) => r.json() as Promise<Info>),
    fetch("/api/channels").then((r) => r.json() as Promise<{ channels: ChannelInfo[] }>),
    fetch("/api/sessions")
      .then((r) => (r.ok ? (r.json() as Promise<{ sessions: SessionInfo[] }>) : { sessions: [] }))
      .catch(() => ({ sessions: [] as SessionInfo[] })),
  ]);
  const sessions = sessionList.sessions;
  const store = new Store();
  store.setInfo(info, channelList.channels);
  const feed = new Feed(store);
  const workbook = loadWorkbook();
  const activeSheet = () => workbook.sheets.find((s) => s.id === workbook.active)!;

  const lapLists = new Map<string, { at: number; laps: LapInfo[] }>();
  const lapsOf = async (session: string): Promise<LapInfo[]> => {
    const held = lapLists.get(session);
    if (held && performance.now() - held.at < LAPS_FRESH_MS) return held.laps;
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

  // ---- docking area -------------------------------------------------------

  const dock: DockviewApi = createDockview(document.getElementById("dock")!, {
    theme: themeAbyss,
    popoutUrl: "/popout.html",
    createComponent: (options) => {
      if (options.name === "camera") return new FramePanel(info.camera_url);
      if (options.name === "session") return new FramePanel(info.session_control_url);
      if (options.name === "map") return new MapPanel(store);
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
  const addMap = () =>
    dock.addPanel({ id: `map-${newId()}`, component: "map", title: "Track map", position: { direction: "right" } });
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
      traces("traces-engine", "Engine", pick("car.rpm"), { referencePanel: driver, direction: "below" });
      dock.addPanel({
        id: "map-lap",
        component: "map",
        title: "Track map",
        position: { direction: "right" },
        initialWidth: 440,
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

  // ---- the active worksheet's view ----------------------------------------

  const lapChoice: { session: string; lap: number | null; ref: number | "fastest" | null; axis: Axis } = {
    session: sessions[0]?.id ?? "",
    lap: null,
    ref: "fastest",
    axis: "distance",
  };
  let lapList: LapInfo[] = [];
  let liveSpan = 60_000;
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

  const applyLapChoice = async () => {
    const turn = ++applying;
    // The view changes kind at once; the laps follow when their list is here.
    if (store.kind !== "lap") store.showLaps(lapChoice.session, null, null, lapChoice.axis);
    feed.sendMode();
    if (!sessions.some((s) => s.id === lapChoice.session)) lapChoice.session = sessions[0]?.id ?? "";
    const laps = lapChoice.session ? await lapsOf(lapChoice.session) : [];
    if (turn !== applying) return;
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
    controlsStale = true;
  };

  const applyView = (view: ViewState) => {
    applying++;
    if (view.kind === "live") {
      store.goLive();
      store.span = liveSpan = view.span;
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
    if (store.kind === "live") return { kind: "live", span: store.span };
    if (store.kind === "range") return { kind: "range", from: store.end - store.span, to: store.end };
    return { kind: "lap", ...lapChoice };
  };

  // ---- worksheets ---------------------------------------------------------

  let lastSaved = "";
  const saveActive = () => {
    const sheet = activeSheet();
    sheet.layout = dock.toJSON();
    sheet.view = currentView();
  };
  const persist = () => {
    const text = JSON.stringify(workbook);
    if (text !== lastSaved) {
      lastSaved = text;
      localStorage.setItem(WORKBOOK_KEY, text);
    }
  };

  const openSheet = (sheet: Sheet) => {
    workbook.active = sheet.id;
    dock.clear();
    applyView(sheet.view);
    try {
      if (sheet.layout) dock.fromJSON(sheet.layout as Parameters<DockviewApi["fromJSON"]>[0]);
      else buildPreset(sheet.preset);
    } catch (error) {
      console.warn("saved layout rejected", error);
      buildPreset(sheet.preset);
    }
    renderTabs();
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
        applyView({ kind: "live", span: liveSpan });
      } else if (kind === "range") {
        // Keep looking at what was on screen: the lap, or the live window.
        const lap = store.kind === "lap" ? store.laps[0] : null;
        const to = lap ? lap.info.end_ms : store.viewEnd();
        const from = lap ? lap.info.start_ms : to - store.span;
        applyView({ kind: "range", from, to });
      } else {
        applyView({ kind: "lap", ...lapChoice });
      }
    };
  }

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
  liveButton.onclick = () => {
    store.goLive();
    store.span = liveSpan;
    feed.sendMode();
  };
  replayButton.onclick = () => {
    const from = new Date(fromInput.value).getTime();
    if (Number.isNaN(from)) return;
    const rate = Number(rateSelect.value);
    localStorage.setItem(REPLAY_KEY, JSON.stringify({ from, rate }));
    store.startReplay(from, rate);
    feed.sendMode();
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
  const liveGroups = [
    el("div", { className: "group" }, liveButton),
    el("div", { className: "group" }, el("label", {}, "Replay from"), fromInput, rateSelect, replayButton, pauseButton),
    el("div", { className: "group" }, el("label", {}, "Window"), ...spanButtons, followButton),
  ];

  // Time range.
  const rangeFrom = el("input", { type: "datetime-local", step: "1", title: "Start of the range (local)" });
  const rangeTo = el("input", { type: "datetime-local", step: "1", title: "End of the range (local)" });
  const rangeSession = el("select", { title: "Show a whole session" });
  rangeSession.append(el("option", { value: "", textContent: "Whole session…" }));
  for (const session of sessions) {
    rangeSession.append(el("option", { value: session.id, textContent: describeSession(session) }));
  }
  const applyRange = () => {
    const from = new Date(rangeFrom.value).getTime();
    const to = new Date(rangeTo.value).getTime();
    if (Number.isNaN(from) || Number.isNaN(to) || to <= from) return;
    store.showRange(from, to);
  };
  rangeFrom.onchange = applyRange;
  rangeTo.onchange = applyRange;
  rangeSession.onchange = () => {
    const session = sessions.find((s) => s.id === rangeSession.value);
    rangeSession.value = "";
    if (session) store.showRange(session.start_ms, session.end_ms);
  };
  const rangeGroups = [
    el("div", { className: "group" }, el("label", {}, "From"), rangeFrom, el("label", {}, "to"), rangeTo),
    el("div", { className: "group" }, rangeSession),
  ];

  // Lap.
  const sessionSelect = el("select", { title: "Session" });
  for (const session of sessions) {
    sessionSelect.append(el("option", { value: session.id, textContent: describeSession(session) }));
  }
  const lapSelect = el("select", { title: "The lap to look at" });
  const refSelect = el("select", { title: "The lap drawn behind it for comparison" });
  const previousLap = el("button", { textContent: "◀", title: "Previous lap" });
  const nextLap = el("button", { textContent: "▶", title: "Next lap" });
  const axisButtons: [Axis, HTMLButtonElement][] = [
    ["distance", el("button", { textContent: "Distance", title: "Draw against distance around the lap" })],
    ["time", el("button", { textContent: "Time", title: "Draw against time into the lap" })],
  ];
  const fitButton = el("button", { textContent: "Whole lap", title: "Show the whole lap" });
  sessionSelect.onchange = () => {
    lapChoice.session = sessionSelect.value;
    lapChoice.lap = null;
    if (lapChoice.ref !== null) lapChoice.ref = "fastest";
    void applyLapChoice();
  };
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
    el("div", { className: "group" }, el("label", {}, "Session"), sessionSelect),
    el("div", { className: "group" }, el("label", {}, "Lap"), previousLap, lapSelect, nextLap),
    el("div", { className: "group" }, el("label", {}, "Reference"), refSelect),
    el("div", { className: "group" }, el("label", {}, "Axis"), ...axisButtons.map(([, b]) => b), fitButton),
  ];

  /** Rebuild the lap pickers after the lap list or the choice changed. */
  const renderLapControls = () => {
    sessionSelect.value = lapChoice.session;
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
  const perfText = el("span");

  document.getElementById("sheets")!.append(
    el("div", { className: "title" }, "Workbench ", el("span", {}, info.vehicle)),
    tabs,
    el("div", { className: "status" }, el("span", {}, dot, statusText), perfText),
  );
  document.getElementById("toolbar")!.append(
    el("div", { className: "group segmented" }, ...kindButtons.map(([, b]) => b)),
    ...liveGroups,
    ...rangeGroups,
    ...lapGroups,
    el(
      "div",
      { className: "group panels" },
      el("button", { textContent: "+ Traces", onclick: () => addTraces([]) }),
      el("button", { textContent: "+ Track map", onclick: () => addMap() }),
      el("button", { textContent: "+ Camera", onclick: () => addSingleton("camera", "Car camera") }),
      el("button", { textContent: "+ Session control", onclick: () => addSingleton("session", "Session control") }),
      el("button", {
        textContent: "Reset layout",
        title: "Put this worksheet's panels back as they started",
        onclick: () => buildPreset(activeSheet().preset),
      }),
    ),
  );

  openSheet(activeSheet());
  lastSaved = JSON.stringify(workbook);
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
    for (const panel of tracePanels) panel.draw();
    for (const panel of mapPanels) panel.draw();
    drawMs += (performance.now() - started - drawMs) * 0.05;
    frames++;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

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

    let text: string;
    let ok = feed.status.connected && !feed.status.error;
    if (store.kind === "range") text = "Time range";
    else if (store.kind === "lap") text = store.laps[0] ? `Lap ${store.laps[0].info.lap}` : "No lap chosen";
    else if (!feed.status.connected) text = "Not connected";
    else if (feed.status.error) text = feed.status.error;
    else if (store.mode === "paused") text = "Replay paused";
    else if (store.mode === "replay") text = `Replay ${store.rate}×`;
    else if (rate > 0) text = "Live";
    else {
      text = "Live: no data arriving";
      ok = false;
    }
    dot.classList.toggle("ok", ok);
    statusText.textContent = text;
    perfText.textContent =
      (store.kind === "live" ? `${Math.round(rate).toLocaleString()} samples/s · ` : "") +
      `draw ${drawMs.toFixed(1)} ms · ${Math.round(fps)} fps` +
      (store.historyNote ? ` · ${store.historyNote}` : "");
  };
  setInterval(refresh, 1000);
  // Controls answer a click at once, not at the next second.
  document.getElementById("toolbar")!.addEventListener("click", () => setTimeout(refresh, 0));
  refresh();
}

void main();
