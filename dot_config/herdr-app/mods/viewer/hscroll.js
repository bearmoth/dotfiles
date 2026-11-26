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

// The sideways part of a wheel or trackpad event, as px to add to the offset. GPUI deltas run
// opposite to the offset (revealing the right is negative). delta.x covers trackpads, and
// Shift+wheel on macOS, which arrives as x. Elsewhere Shift+wheel arrives as y: vertical says so,
// and the viewer then stops the event so the list doesn't scroll down as well.
export function sideways(event) {
  const x = event.delta?.x ?? 0, y = event.delta?.y ?? 0;
  if (x) return { dx: -x, vertical: false };
  if (event.modifiers?.shift && y) return { dx: -y, vertical: true };
  return { dx: 0, vertical: false };
}

// The indicator's thumb on a track `track` px long: as wide as the visible share of the longest
// line, placed by the offset. null when nothing overflows, so nothing is drawn.
export function thumb(x, max, visible, track, min = 24) {
  if (max <= 0 || track <= 0) return null;
  const width = Math.min(track, Math.max(min, track * visible / (visible + max)));
  return { left: (track - width) * clampShift(x, max) / max, width };
}
