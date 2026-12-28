// Small boxes that drop from a button in the header or toolbar: the add-panel
// menu and the status details. The browser's own popover closes them on Escape
// or on a click elsewhere, and draws them above the docking area.

/** Drop `box` from `button` when it is clicked, kept inside the window. */
export function dropFrom(button: HTMLButtonElement, box: HTMLElement): void {
  box.popover = "auto";
  box.classList.add("popup");
  button.popoverTargetElement = box;
  document.body.append(box);
  const place = () => {
    const from = button.getBoundingClientRect();
    // Both buttons sit at the right of the window: line up the right edges.
    box.style.left = `${Math.max(from.right - box.offsetWidth, 4)}px`;
    box.style.top = `${from.bottom + 4}px`;
  };
  box.addEventListener("toggle", () => {
    if (box.matches(":popover-open")) place();
  });
  // The button moves when the window is resized, and a click into an embedded
  // page never reaches this one.
  window.addEventListener("resize", () => box.hidePopover());
  window.addEventListener("blur", () => box.hidePopover());
}
