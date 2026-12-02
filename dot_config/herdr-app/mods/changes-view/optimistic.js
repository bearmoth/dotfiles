// Pure helper, no herdr imports (`node --test mods/changes-view` covers it).
import { stageState, isConflict } from "./staging.js";
import { sameRepo } from "./signals.js";

// What the file list will look like once a stage or unstage lands, so the checkboxes can change the
// moment they are clicked instead of after git and a whole-repo refresh. `paths` are what the write
// is given: files, folders, or ".". Predicts git add -A and restore --staged (rm --cached with no
// HEAD, where everything staged is "A"). A file git would drop from the list leaves it.
export function ticked(files, paths, stage) {
  // One lookup per file and per folder above it, not a pass over every path: a write that leaves
  // out a conflict names each other file, and the list can run to tens of thousands.
  const named = new Set(paths), all = named.has(".");
  const hit = (p) => {
    if (all || named.has(p)) return true;
    for (let i = p.lastIndexOf("/"); i > 0; i = p.lastIndexOf("/", i - 1)) if (named.has(p.slice(0, i))) return true;
    return false;
  };
  const out = [];
  for (const f of files) {
    if (isConflict(f.xy) || !hit(f.path)) { out.push(f); continue; }
    const [x, y] = f.xy, added = f.fresh || x === "?" || x === "A";
    // Added in the index, deleted from the work tree: either write leaves nothing to list.
    if (x === "A" && y === "D") continue;
    const xy = stage
      ? (y === "D" ? "D " : f.fresh || x === "?" ? "A " : x === " " ? y + " " : x + " ")
      : (added ? "??" : x === " " ? f.xy : " " + (y === " " ? x : y));
    out.push({ ...f, xy, stage: stageState(xy) });
  }
  return out;
}

// The ledger of our own writes that git hasn't confirmed yet, and a counter of writes.
// Git is the source of truth: a tick is only a prediction, shown until a refresh that started
// after its write finished has landed. Every write bumps the counter when it finishes; a refresh
// records the counter when it starts and its answer is thrown away (and the refresh run again) if
// it moved, because that answer may have read the index from either side of the write.
// Ops: { id, paths, stage, from ("viewer" or the sidebar), t, done (counter or null), tick (false
// for a viewer hunk: its file's box is left alone) }.
export const STALE_MS = 10000;
export const ledger = () => ({ gen: 0, ops: [] });

// A write is about to run: its boxes tick now (none, for a viewer hunk: tick false). The counter
// stays: an unfinished write's tick lies over whatever a refresh brings, so only its finish can
// make a refresh's answer stale.
export const issue = (l, op) => ({ ...l, ops: [...l.ops, { ...op, done: null }] });

// A write finished. A failed one is dropped at once, so the boxes go back to git's last answer.
export function settle(l, id, ok) {
  const gen = l.gen + 1;
  return { gen, ops: ok ? l.ops.map((o) => (o.id === id ? { ...o, done: gen } : o)) : l.ops.filter((o) => o.id !== id) };
}

// A write still running (ours or the viewer's): its tick is a prediction, so nothing may commit on it.
export const writing = (l) => l.ops.some((o) => o.done === null);

// A write that sent no start has ended (a side taken, a hunk discarded): a refresh spanning it is stale too.
export const bump = (l) => ({ ...l, gen: l.gen + 1 });

// A refresh that started when the counter was `from` has git's answer. Apply it only if nothing was
// written since. Applying drops the ops it confirms (finished before it started) and viewer ops that
// never reported back (the viewer closed mid-write): the 10 s refresh is what clears those.
export function land(l, from, now) {
  if (l.gen !== from) return { apply: false, ledger: l };
  const ops = l.ops.filter((o) => !(o.done !== null && o.done <= from) && !(o.from === "viewer" && o.done === null && now - o.t > STALE_MS));
  return { apply: true, ledger: { ...l, ops } };
}

// What the boxes show: git's last answer with the unconfirmed writes laid on top, in click order.
// (A viewer hunk, tick false, lays nothing: it doesn't stage its file whole.)
export const shown = (files, l) => l.ops.reduce((out, o) => (o.tick === false ? out : ticked(out, o.paths, o.stage)), files);

// The sidebar hearing the viewer (signals.js): `starting` (git.stage) ticks its file now, or for a
// hunk (tick: false) ticks nothing but still counts as a write running, so nothing commits under
// it; `finished` (git.changed) settles that write, or for one that sent no start (a side taken, a
// hunk discarded) still makes a refresh in flight stale. Either way it asks for a refresh. null
// when neither is about this repo. note: a failed write's message (naming its file), null when a
// write worked (clear an earlier one), undefined to leave the note alone.
export function hear(l, starting, finished, root, on, now) {
  const start = sameRepo(starting, root, on) && Array.isArray(starting.paths), end = sameRepo(finished, root, on);
  if (!start && !end) return null;
  if (start) l = issue(l, { id: starting.op ?? starting.n, paths: starting.paths, stage: Boolean(starting.stage), from: "viewer", t: now, ...(starting.tick === false ? { tick: false } : {}) });
  if (!end) return { ledger: l, refresh: false, note: undefined };
  l = finished.op ? settle(l, finished.op, finished.ok !== false) : bump(l);
  const note = finished.error ? (finished.paths?.length === 1 ? `${finished.paths[0]}: ${finished.error}` : finished.error) : null;
  return { ledger: l, refresh: true, note };
}

// Everything heard since the last render: all the starts first (so a quick write's done never comes
// before its own tick), then the ends. Same result shape as hear(); a failure's note wins over a
// later success's "clear" in the same batch (the last failure if several).
export function hearAll(l, starts, ends, root, on, now) {
  let out = null;
  for (const [s, f] of [...starts.map((s) => [s, null]), ...ends.map((f) => [null, f])]) {
    const h = hear(out?.ledger ?? l, s, f, root, on, now);
    if (!h) continue;
    out = { ledger: h.ledger, refresh: Boolean(out?.refresh || h.refresh), note: typeof h.note === "string" ? h.note : typeof out?.note === "string" ? out.note : h.note ?? out?.note };
  }
  return out;
}
