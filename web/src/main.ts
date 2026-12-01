// The workbench shell: a toolbar over a docking area of panels.

import {
  createDockview,
  themeAbyss,
  type DockviewApi,
  type GroupPanelPartInitParameters,
  type IContentRenderer,
  type IHeaderActionsRenderer,
} from "dockview-core";
import "./style.css";
import { Feed } from "./feed";
import { Store, type ChannelInfo, type Info } from "./store";
import { TracePanel, tracePanels } from "./trace";

const LAYOUT_KEY = "openlaps.workbench.layout.v1";
const REPLAY_KEY = "openlaps.workbench.replay.v1";
const SPANS: [string, number][] = [
  ["10 s", 10_000],
  ["1 min", 60_000],
  ["5 min", 300_000],
  ["30 min", 1_800_000],
  ["2 h", 7_200_000],
];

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

async function main(): Promise<void> {
  const [info, channelList] = await Promise.all([
    fetch("/api/info").then((r) => r.json() as Promise<Info>),
    fetch("/api/channels").then((r) => r.json() as Promise<{ channels: ChannelInfo[] }>),
  ]);
  const store = new Store();
  store.setInfo(info, channelList.channels);
  const feed = new Feed(store);

  // ---- docking area -------------------------------------------------------

  const dock: DockviewApi = createDockview(document.getElementById("dock")!, {
    theme: themeAbyss,
    popoutUrl: "/popout.html",
    createComponent: (options) => {
      if (options.name === "camera") return new FramePanel(info.camera_url);
      if (options.name === "session") return new FramePanel(info.session_control_url);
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

  let traceCount = 0;
  const addTraces = (channels: string[], title?: string) => {
    traceCount++;
    return dock.addPanel({
      id: `traces-${Date.now()}-${traceCount}`,
      component: "traces",
      title: title ?? `Traces ${traceCount}`,
      params: { channels },
      position: dock.activeGroup ? { referenceGroup: dock.activeGroup, direction: "below" } : undefined,
    });
  };
  const addSingleton = (id: "camera" | "session", title: string) => {
    const existing = dock.getPanel(id);
    if (existing) {
      existing.api.setActive();
      return;
    }
    dock.addPanel({ id, component: id, title, renderer: "always", position: { direction: "right" } });
  };

  const defaultLayout = () => {
    dock.clear();
    const known = new Set(store.channels.map((c) => c.name));
    const pick = (...names: string[]) => names.filter((n) => known.has(n));
    const engine = dock.addPanel({
      id: "traces-engine",
      component: "traces",
      title: "Engine",
      params: { channels: pick("car.rpm", "car.throttle_pos", "car.accel_pedal_pos") },
    });
    dock.addPanel({
      id: "traces-motion",
      component: "traces",
      title: "Speed and g",
      params: { channels: pick("position.speed", "car.vehicle_speed", "car.accel_x", "car.accel_y") },
      position: { referencePanel: engine, direction: "below" },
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

  const saved = localStorage.getItem(LAYOUT_KEY);
  try {
    if (saved) dock.fromJSON(JSON.parse(saved));
    else defaultLayout();
  } catch (error) {
    console.warn("saved layout rejected", error);
    defaultLayout();
  }
  let lastSaved = saved ?? "";
  setInterval(() => {
    const layout = JSON.stringify(dock.toJSON());
    if (layout !== lastSaved) {
      lastSaved = layout;
      localStorage.setItem(LAYOUT_KEY, layout);
    }
  }, 2000);

  // ---- toolbar ------------------------------------------------------------

  const remembered = JSON.parse(localStorage.getItem(REPLAY_KEY) ?? "{}") as { from?: number; rate?: number };
  const liveButton = el("button", { textContent: "Live" });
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
      store.span = ms;
    };
    return button;
  });
  const dot = el("span", { className: "dot" });
  const statusText = el("span");
  const perfText = el("span");

  liveButton.onclick = () => {
    store.goLive();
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

  document.getElementById("toolbar")!.append(
    el("div", { className: "title" }, "Workbench ", el("span", {}, info.vehicle)),
    el("div", { className: "group" }, liveButton),
    el("div", { className: "group" }, el("label", {}, "Replay from"), fromInput, rateSelect, replayButton, pauseButton),
    el("div", { className: "group" }, el("label", {}, "Window"), ...spanButtons, followButton),
    el(
      "div",
      { className: "group" },
      el("button", { textContent: "+ Traces", onclick: () => addTraces([]) }),
      el("button", { textContent: "+ Camera", onclick: () => addSingleton("camera", "Car camera") }),
      el("button", { textContent: "+ Session control", onclick: () => addSingleton("session", "Session control") }),
      el("button", { textContent: "Reset layout", onclick: defaultLayout }),
    ),
    el("div", { className: "status" }, el("span", {}, dot, statusText), perfText),
  );

  // ---- frame loop and status ----------------------------------------------

  let drawMs = 0;
  let frames = 0;
  const frame = () => {
    const started = performance.now();
    store.ensureHistory();
    for (const panel of tracePanels) panel.draw();
    drawMs += (performance.now() - started - drawMs) * 0.05;
    frames++;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  let lastSamples = 0;
  let lastFrames = 0;
  let lastAt = performance.now();
  setInterval(() => {
    const now = performance.now();
    const seconds = (now - lastAt) / 1000;
    const rate = (store.samplesTotal - lastSamples) / seconds;
    const fps = (frames - lastFrames) / seconds;
    lastSamples = store.samplesTotal;
    lastFrames = frames;
    lastAt = now;

    liveButton.classList.toggle("on", store.mode === "live");
    replayButton.classList.toggle("on", store.mode !== "live");
    followButton.classList.toggle("on", store.follow);
    pauseButton.disabled = store.mode === "live";
    pauseButton.textContent = store.mode === "paused" ? "Resume" : "Pause";
    for (const [index, [, ms]] of SPANS.entries()) spanButtons[index].classList.toggle("on", store.span === ms);

    let text: string;
    if (!feed.status.connected) text = "Not connected";
    else if (feed.status.error) text = feed.status.error;
    else if (store.mode === "paused") text = "Replay paused";
    else if (store.mode === "replay") text = `Replay ${store.rate}×`;
    else if (rate > 0) text = "Live";
    else text = "Live: no data arriving";
    dot.classList.toggle("ok", feed.status.connected && !feed.status.error && (rate > 0 || store.mode === "paused"));
    statusText.textContent = text;
    perfText.textContent =
      `${Math.round(rate).toLocaleString()} samples/s · draw ${drawMs.toFixed(1)} ms · ${Math.round(fps)} fps` +
      (store.historyNote ? ` · history ${store.historyNote}` : "");
  }, 1000);
}

void main();
