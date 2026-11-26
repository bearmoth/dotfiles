// Pure helpers for the viewer pane: no herdr imports, so `node --test mods/viewer` covers them.

// Loads of one item can finish in any order: the reload after a write, a git.changed signal and the
// folder watch (which also wakes on index.lock mid-write) can all be running at once. Each load
// takes a number as it starts; its result is used unless a later-started one has been used already.
// (Not "unless a later one has started": a steady run of watch events would starve the pane.)
export function loads() {
  let started = 0, used = 0;
  return {
    start: () => ++started,
    use(n) { if (n < used) return false; used = n; return true; },
  };
}

// The scroll offset, held to what the content can really scroll: a short diff can't move, but the
// handle still counts wheel movement, and overlays drawn from it would drift off their rows.
// A viewport of 0 (not laid out yet) holds it to the content's height.
export function clampScroll(offset, rows, rowHeight, viewport) {
  const max = Math.max(0, rows * rowHeight - (viewport || 0));
  return Math.min(Math.max(0, offset || 0), max);
}

// The rows a button overlay can be drawn on (handlers can't go on virtual-list rows): the ones on
// screen, less any under the pinned section header (the top row's slot). y is the row's top.
export function overlayRows(count, rowHeight, top, viewport) {
  const out = [];
  for (let i = Math.max(0, Math.floor(top / rowHeight)); i < count && i * rowHeight - top < viewport; i++) {
    const y = i * rowHeight - top;
    if (y >= rowHeight) out.push({ i, y });
  }
  return out;
}
