// One viewport-aware anchor for toolbars, drawers and native <dialog> composers.
export function positionPicker(trigger, panel, { width: preferred, height: preferredHeight }) {
  const r = trigger.getBoundingClientRect();
  const edge = 12, gap = 6;
  const width = Math.min(preferred, window.innerWidth - 2 * edge);
  const above = Math.max(0, r.top - edge - gap);
  const below = Math.max(0, window.innerHeight - r.bottom - edge - gap);
  const flip = below < preferredHeight && above > below;
  panel.style.width = width + "px";
  panel.style.maxHeight = Math.min(preferredHeight, flip ? above : below) + "px";
  panel.style.left = Math.max(edge, Math.min(r.left, window.innerWidth - width - edge)) + "px";
  panel.style.top = flip ? "auto" : r.bottom + gap + "px";
  panel.style.bottom = flip ? window.innerHeight - r.top + gap + "px" : "auto";
  panel.dataset.side = flip ? "above" : "below";
}
