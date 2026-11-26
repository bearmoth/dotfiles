// Synced sideways scrolling for the side-by-side diff: one offset moves both halves' code text
// (numbers and signs stay put). Pure, so `node --test mods/viewer` covers it. The viewer keeps
// the offset itself: a native scroll area's offset can't be set from a script, so two of them
// couldn't be kept in step.

// The offset, kept within [0, max]. Fractions are kept; the viewer rounds when it draws.
export const clampShift = (x, max) => Math.max(0, Math.min(max, x));

// How far the text can move: the largest overshoot of the widest line past the visible code
// width, over each kind of row ({ content, visible } in px: the halves, and full-width rows).
export const maxShift = (widths) => Math.max(0, ...widths.map(w => Math.ceil(w.content - w.visible)));

// The limits for side by side: the halves' (pair) and full-width rows' (full) own, each from
// { content, visible } px. max, the larger, bounds the shared offset; visible is the code width of
// the kind that set it, for the thumb.
export function limits({ pair, full }) {
  const p = maxShift([pair]), f = maxShift([full]);
  return { pair: p, full: f, max: Math.max(p, f), visible: f > p ? full.visible : pair.visible };
}

// How far one kind of row is drawn shifted: the shared offset, stopped at that kind's own limit so
// its text never scrolls out of sight while the other kind still has more. Whole px.
export const drawShift = (x, limit) => Math.round(Math.min(x, limit));

// The sideways part of a wheel or trackpad event, given how far the text can move (max): dx is px
// to add to the offset, stop says to keep the event from the list. GPUI deltas run opposite to the
// offset (revealing the right is negative).
// - x counts only when it's the larger axis: trackpads report a little x on a vertical swipe, and
//   taking it would creep the text sideways. This covers Shift+wheel on macOS, which arrives as x.
// - A purely sideways event is stopped: the list only scrolls vertically, and might take x as y.
//   A diagonal goes on to the list, so its vertical part still scrolls.
// - Shift+vertical wheel (not macOS) is sideways only, so it is stopped too.
// - With nothing to scroll (max 0) the event is left alone, and Shift+wheel stays vertical.
export function sideways(event, max) {
  const x = event.delta?.x ?? 0, y = event.delta?.y ?? 0;
  if (max <= 0) return { dx: 0, stop: false };
  if (Math.abs(x) > Math.abs(y)) return { dx: -x, stop: y === 0 };
  if (event.modifiers?.shift && y && !x) return { dx: -y, stop: true };
  return { dx: 0, stop: false };
}

// The indicator's thumb on a track `track` px long: as wide as the visible share of the longest
// line, placed by the offset. null when nothing overflows, so nothing is drawn.
export function thumb(x, max, visible, track, min = 24) {
  if (max <= 0 || track <= 0) return null;
  const width = Math.min(track, Math.max(min, track * visible / (visible + max)));
  return { left: (track - width) * clampShift(x, max) / max, width };
}
