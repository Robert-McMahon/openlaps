// The "Reference" tick each panel has for drawing the reference lap.

import type { Store } from "./store";

export class ReferenceTick {
  readonly element: HTMLLabelElement;
  private readonly box: HTMLInputElement;

  constructor(
    private readonly store: Store,
    doc: Document,
    on: boolean,
    changed: (on: boolean) => void,
  ) {
    this.element = doc.createElement("label");
    this.element.className = "reference-tick";
    this.element.title = "Show the reference lap in this panel";
    this.element.hidden = true;
    this.box = doc.createElement("input");
    this.box.type = "checkbox";
    this.box.checked = on;
    this.box.onchange = () => changed(this.box.checked);
    this.element.append(this.box, "Reference");
  }

  set(on: boolean): void {
    this.box.checked = on;
  }

  /** Whether to draw the reference lap. Called each frame; the tick shows only where there is a lap. */
  get on(): boolean {
    const lap = this.store.onLap;
    if (this.element.hidden === lap) this.element.hidden = !lap;
    return lap && this.box.checked;
  }
}
