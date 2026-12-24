// The channel picker: a search box and list, dropped from an "+ Channel" button.

import type { Store } from "./store";

export function openPicker(
  store: Store,
  anchor: HTMLElement,
  shown: () => string[],
  most: number,
  pick: (name: string) => void,
): void {
  const doc = anchor.ownerDocument;
  doc.querySelector(".picker")?.remove();
  const picker = doc.createElement("div");
  picker.className = "picker";
  const input = doc.createElement("input");
  const full = shown().length >= most;
  input.placeholder = full ? `Panel is full (${most} channels)` : "Search channels";
  input.disabled = full;
  const list = doc.createElement("div");
  list.className = "picker-list";
  const render = () => {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    const have = new Set(shown());
    list.replaceChildren();
    let count = 0;
    for (const channel of store.channels) {
      if (have.has(channel.name)) continue;
      const text = channel.name.toLowerCase();
      if (!words.every((w) => text.includes(w))) continue;
      if (++count > 200) break;
      const row = doc.createElement("button");
      row.className = "picker-row";
      row.textContent = channel.name;
      const units = doc.createElement("span");
      units.textContent = channel.units;
      row.append(units);
      row.onclick = () => {
        pick(channel.name);
        close();
      };
      list.append(row);
    }
    if (count === 0) list.textContent = "No matching channel";
  };
  const close = () => {
    picker.remove();
    doc.removeEventListener("pointerdown", outside, true);
  };
  const outside = (event: Event) => {
    if (!picker.contains(event.target as Node)) close();
  };
  input.oninput = render;
  input.onkeydown = (event) => {
    if (event.key === "Escape") close();
    if (event.key === "Enter") (list.querySelector(".picker-row") as HTMLElement | null)?.click();
  };
  picker.append(input, list);
  const box = anchor.getBoundingClientRect();
  picker.style.left = `${Math.max(Math.min(box.left, doc.documentElement.clientWidth - 330), 4)}px`;
  picker.style.top = `${box.bottom + 4}px`;
  doc.body.append(picker);
  doc.addEventListener("pointerdown", outside, true);
  render();
  input.focus();
}
