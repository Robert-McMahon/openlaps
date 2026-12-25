// The alerts strip: what the pit's notifier says is firing, in the page
// header. It only shows them. Acknowledging is done on the notifier's own
// page, which the strip opens.

export interface FiringAlert {
  name: string;
  summary: string;
  severity: string;
  age_s: number | null;
  acknowledged: boolean;
}

export interface AlertsReply {
  /** False when this pit has no notifier for the workbench to ask. */
  available: boolean;
  reachable?: boolean;
  /** False when the rules have stopped reporting in: nothing is being checked. */
  watching?: boolean | null;
  active?: FiringAlert[];
}

export interface Strip {
  state: "hidden" | "clear" | "unknown" | "warning" | "critical";
  text: string;
  detail: string;
}

const NAMED = 2;

function age(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "";
  if (seconds < 90) return `${Math.round(seconds)} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

/** What the strip says for one answer from the server. */
export function describe(reply: AlertsReply | null): Strip {
  if (reply === null) return { state: "unknown", text: "Alerts: no answer", detail: "The workbench service did not answer." };
  if (!reply.available) return { state: "hidden", text: "", detail: "" };
  if (!reply.reachable) {
    return { state: "unknown", text: "Alerts: notifier away", detail: "The notifier did not answer, so what is firing is not known." };
  }
  const active = reply.active ?? [];
  if (active.length === 0) {
    if (reply.watching === false) {
      return { state: "unknown", text: "Alerts: not being checked", detail: "The alert rules have stopped reporting in." };
    }
    return { state: "clear", text: "No alerts", detail: "Nothing is firing." };
  }
  const critical = active.some((a) => a.severity === "critical");
  const names = active.slice(0, NAMED).map((a) => a.name);
  if (active.length > NAMED) names.push(`+${active.length - NAMED}`);
  const detail = active
    .map((a) => {
      const parts = [a.severity, age(a.age_s), a.acknowledged ? "acknowledged" : ""].filter(Boolean).join(", ");
      return `${a.name} (${parts})${a.summary ? `: ${a.summary}` : ""}`;
    })
    .join("\n");
  return {
    state: critical ? "critical" : "warning",
    text: `${active.length} ${active.length === 1 ? "alert" : "alerts"}: ${names.join(", ")}`,
    detail,
  };
}

const POLL_MS = 5_000;

/** The strip's element, kept up to date. `url` is the notifier's page. */
export function alertsStrip(url: string): HTMLAnchorElement {
  const strip = document.createElement("a");
  strip.className = "alerts";
  strip.href = url;
  strip.target = "_blank";
  strip.rel = "noopener";
  strip.dataset.state = "hidden";
  const refresh = async (): Promise<void> => {
    let reply: AlertsReply | null = null;
    try {
      const response = await fetch("/api/alerts");
      if (response.ok) reply = (await response.json()) as AlertsReply;
    } catch {
      // Shown as no answer.
    }
    const said = describe(reply);
    strip.dataset.state = said.state;
    strip.textContent = said.text;
    strip.title = said.detail ? `${said.detail}\n\nOpens the alerts page, where they are acknowledged.` : "";
  };
  void refresh();
  setInterval(() => void refresh(), POLL_MS);
  return strip;
}
