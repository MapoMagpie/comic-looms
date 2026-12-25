// Player controls are siblings of the reader's keyboard listener surfaces.
// Restore the active reader without scrolling or changing keyboard bindings.
export function focusReaderSurface(surface: HTMLElement) {
  if (!surface.isConnected || surface.closest(".ehvp-root-collapse, .big-img-frame-collapse")) return;
  const active = (surface.getRootNode() as Document | ShadowRoot).activeElement;
  if (active !== surface) surface.focus({ preventScroll: true });
}

// Keep custom mouse controls from moving focus away from the reader. Do not
// bind native range inputs here; they must retain their keyboard behavior.
export function keepReaderFocusOnMouse(control: HTMLElement, restore: () => void) {
  control.addEventListener("mousedown", event => {
    if (event.button === 0) event.preventDefault();
  });
  control.addEventListener("mouseup", event => {
    if (event.button === 0) restore();
  });
  control.addEventListener("click", event => {
    // Keyboard and assistive-technology activation has detail === 0.
    if (event.detail > 0) restore();
  });
}
