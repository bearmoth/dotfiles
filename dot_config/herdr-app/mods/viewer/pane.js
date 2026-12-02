// Pure helpers for the viewer pane: no herdr imports, so `node --test mods/viewer` covers them.
import { extraWatch, watcher, ignorable } from "./watch.js";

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

// Reload when anything under the item's folder changes (local folders only; others refresh
// when reopened). A diff also watches its git dir when that is elsewhere (a linked worktree), and
// skips batches that can't change it (agents' worktrees, objects, lock files: watch.js).
// herdr's exec and watchFolder are passed in. live() is false once the pane shows something else;
// onChange(cx) reloads; onFault(error, cx) is told when that reload throws, or when starting a
// diff's watches does (bugs, which the spawned task would otherwise swallow; the stale-cx bug was
// the second kind), with a cx it can use. Not told once the pane shows something else. onFault
// is required: without one a fault would vanish again. Returns the watches, for stop().
export function watchItem(cx, it, { exec, watchFolder }, live, onChange, onFault) {
  if (typeof onFault !== "function") throw new TypeError("watchItem needs onFault: a reload that throws must be reported");
  const watches = [];
  if (it.on) return watches;
  // Each cx is the one its callback was handed: a cx kept past the call that gave it throws, and a
  // diff only starts its watches after an await (from render, that left them never started).
  const start = (cx, path, gitDir) => {
    const w = watcher(watchFolder, path);
    watches.push(w);
    // Watch reclaimed or folder gone (run() rejects): content stays as last loaded. A reload that
    // throws is reported and the watch goes on (watch.js).
    cx.spawn(async cx => {
      try { await w.run((batch) => { if (live() && !ignorable(batch, path, gitDir)) onChange(cx); }, (e) => { if (live()) onFault(e, cx); }); }
      catch { /* the watch failed */ }
    });
  };
  if (it.kind !== "diff") { start(cx, it.root, null); return watches; }
  cx.spawn(async (cx) => {
    try {
      const r = await exec("git", ["rev-parse", "--absolute-git-dir"], { cwd: it.root }).catch(() => null);
      const gitDir = r?.code === 0 ? r.stdout.trim() : null, extra = extraWatch(it.root, gitDir);
      if (!live()) return;
      start(cx, it.root, gitDir);
      if (extra) start(cx, extra, gitDir);
    } catch (e) { if (live()) onFault(e, cx); }
  });
  return watches;
}

// The header's line for a reload (or a watch start-up) that threw: the raw error, for reporting.
export const reloadFailed = (e) => `Reload failed: ${String(e).replace(/^Error: /, "")}`;

// A split key pressed in this pane (keys.json "mod:viewer": split-right, split-down). herdr gives a
// split's new terminal the focused terminal's folder, and a mod pane has none, so it falls back
// to the folder the space was made in, which may be another project entirely. So the pane opens
// the terminal itself, beside it, in the root of what it shows (the repo root, inside a repo).
// Returns the command to run ({ name, args }) or null: not a split, or not this copy's.
// - Every viewer copy may hear the key, so only the one whose pane has the keyboard answers. Its
//   pane is the viewer pane of the tab that holds its vid (open.js keeps one viewer a tab).
// - With no root to give (nothing shown) it splits its own pane as herdr would.
// - A copy that can't find its pane (its vid is in no tab) still splits the focused viewer pane,
//   if no other copy owns that pane: the key was taken from herdr's own split, and must not go dead.
//   (If the shared tab list were lost with several copies alive, and herdr hands the key to all of
//   them, each would split once. Rather that than a dead key.)
// tabs: shared "viewer.tabs" (tab -> vid); panes, focused: herdr's.
export function splitCommand(command, { vid, item, tabs, panes, focused }) {
  const place = { "split-right": "right", "split-down": "down" }[command];
  if (!place) return null;
  const owners = tabs ?? {}, viewers = (panes ?? []).filter((p) => p.mod === "viewer");
  const plain = (pane) => ({ name: "pane.split", args: { direction: place, pane } });
  const tab = Object.keys(owners).find((t) => owners[t] === vid);
  if (tab === undefined) {
    const at = viewers.find((p) => p.pane === focused?.pane);
    return at && !owners[at.tab] ? plain(at.pane) : null;
  }
  const mine = viewers.find((p) => p.tab === tab)?.pane;
  if (!mine || focused?.pane !== mine) return null;
  return item?.root ? { name: "terminal.open", args: { folder: item.root, place } } : plain(mine);
}

// The header's line for a key command that threw: a split herdr refused (say, the folder is gone),
// or anything else. The raw error, for reporting.
export const commandFailed = (command, e) => `${command.startsWith("split-") ? "Split" : "Key command"} failed: ${String(e).replace(/^Error: /, "")}`;
