// TEMPORARY. A diagnostic for the staging bugs Phil reported (a box ticking, unticking, then ticking
// again; unticking a nested file unstaging other files; the tree lagging). Remove it once that's
// found and fixed, or after a few weeks with no repro: see dotfiles#TBD for what to delete.
//
// Kept identical in mods/changes-view and mods/viewer. A small rolling log of stage actions, for
// working out what a stage button really did. Pure: herdr's exec/readTextFile/writeTextFile are
// passed in, so `node --test` covers it. The sidebar has its file to itself, but every viewer pane
// writes the viewer's, so a write that loses that race reads the file again and retries.
// Capped by bytes, not lines: readTextFile reads at most 1 MiB, and a log it can't read back whole
// could never be written again (writeTextFile's `expected` would never match).
//
// Each stage action logs two lines, matched by `op`:
//   the action: `screen` (the boxes shown when clicked, before any tick, with the other files in the
//     clicked file's folder and the folder rows), `git.before` and `git.after` (read from git just
//     before and just after the write, for the same paths: a code ending in "*" means only the
//     index side was read), `ms` (queue: click to write start; read; write; after), `mismatch`;
//   kind "shown": how the boxes for those paths changed (`display`: [ms since the click, boxes]),
//     `ms.confirm` (when git's answer from after the write was on screen; null: never seen), and
//     `mismatch` for what only that shows (flicker, end).
// The sidebar also logs a "shown" line for each viewer write it hears (its op is the viewer's).
import { stageState } from "./staging.js";

export const KEEP_MS = 6 * 3600 * 1000, MAX_BYTES = 256 * 1024, MAX_ENTRY = 8 * 1024, SHOW = 40;
// Follow an action's boxes this long at most; follow at most TRACK files; read git around at most
// SCOPE_MAX paths (more, or "." for Stage all, reads the index alone, repo-wide).
export const FOLLOW_MS = 12000, TRACK = 20, SCOPE_MAX = 40, EVENTS = 16;

// UTF-8 bytes in a string (herdr's runtime has no Buffer or TextEncoder).
export function bytes(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i), d = s.charCodeAt(i + 1);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && d >= 0xdc00 && d < 0xe000) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

// Lists and maps cut to n items (a last "… N more" says how many went), long strings cut short.
// The entry's own fields are all kept: only what they hold shrinks.
function shrink(v, n, top = false) {
  if (typeof v === "string") return v.length > 300 ? v.slice(0, 300) + "…" : v;
  if (Array.isArray(v)) { const out = v.slice(0, n).map((x) => shrink(x, n)); if (v.length > n) out.push(`… ${v.length - n} more`); return out; }
  if (v && typeof v === "object") {
    const all = Object.entries(v), kept = top ? all : all.slice(0, n), out = Object.fromEntries(kept.map(([k, x]) => [k, shrink(x, n)]));
    if (all.length > kept.length) out["…"] = `${all.length - kept.length} more`;
    return out;
  }
  return v;
}

// One entry as a JSON line of at most `max` bytes (paths and file lists in a big repo can be long).
// At worst only its plain fields (time, who, action, op, codes) are kept.
export function fit(entry, max = MAX_ENTRY) {
  let line = JSON.stringify(entry);
  for (let n = SHOW; bytes(line) > max && n >= 1; n = Math.floor(n / 2)) line = JSON.stringify({ ...shrink(entry, n, true), cut: true });
  if (bytes(line) > max) line = JSON.stringify({ ...Object.fromEntries(Object.entries(entry).filter(([, v]) => v === null || typeof v !== "object").map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 200) : v])), cut: true });
  return line;
}

// The log with one more entry (or none: only prune), minus anything older than KEEP_MS or junk,
// then the oldest whole entries until it fits in MAX_BYTES.
export function append(text, entry, now = Date.now()) {
  const keep = (text || "").split("\n").filter((l) => { try { return now - JSON.parse(l).t <= KEEP_MS; } catch { return false; } });
  if (entry) keep.push(fit(entry));
  let from = keep.length, size = 0;
  while (from > 0 && size + bytes(keep[from - 1]) + 1 <= MAX_BYTES) size += bytes(keep[--from]) + 1;
  return from < keep.length ? keep.slice(from).join("\n") + "\n" : "";
}

// Write the log with `entry` added (null: just prune). A write that lost a race re-reads and tries
// again; a file that can't be read back (unreadable, or past 1 MiB) is removed and started afresh,
// so logging never stalls. A log with nothing left in it is removed.
async function save({ exec, readTextFile, writeTextFile, now }, file, entry) {
  for (let i = 0; i < 3; i++) {
    let cur;
    try { cur = await readTextFile(file); } catch { break; }
    const next = append(cur ?? "", entry, now());
    if (next === (cur ?? "")) return;
    if (!next) break;
    try { await writeTextFile(file, next, cur); return; } catch {}
  }
  await exec("rm", ["-f", "--", file]);
  const next = append("", entry, now());
  if (next) await writeTextFile(file, next, null);
}

// The tracer's own git reads, like the panes': nothing written under .git (the folder watch would
// see it and start a refresh, the very race being looked at), and a short timeout.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const READ_MS = 2000;

const covers = (paths, p) => paths.some((q) => q === "." || p === q || p.startsWith(q + "/"));
const parent = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

// What to read around a write, kept cheap in a big repo: `full`, the paths themselves, with
// `git status` (both sides, so the box state); `near`, their folders, from the index alone
// (`git diff --cached`: no scan of the work tree), so a neighbour staged or unstaged shows up.
// A top-level file has no folder read (that would be the whole repo).
export function scope(paths) {
  if (paths.includes(".") || paths.length > SCOPE_MAX) return { full: [], near: [], wide: true };
  const full = [...new Set(paths)], near = [...new Set(full.map(parent).filter((d) => d && !covers(full, d)))];
  return { full, near, wide: false };
}
const inScope = (sc, p) => sc.wide || covers(sc.full, p) || covers(sc.near, p);

// `git status --porcelain=v1 -z`: path -> XY. `git diff --cached --name-status -z`: path -> X + "*".
export function parseStatus(out) {
  const files = {};
  for (const e of out.split("\0")) if (e.length > 3) files[e.slice(3)] = e.slice(0, 2);
  return files;
}
export function parseCached(out) {
  const files = {}, parts = out.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) files[parts[i + 1]] = parts[i][0] + "*";
  return files;
}

// What the screen showed for a click on `paths`: each listed file in their scope (path -> XY), and
// the folder rows above them (`dirs`: the tree's row states). `limited`: the list was cut at 1,000
// files, so a file missing from it may just not have been listed.
export function screenOf(files, paths, { dirs = null, limited = false } = {}) {
  const sc = scope(paths), out = { files: {} };
  for (const f of files) if (inScope(sc, f.path)) out.files[f.path] = f.xy;
  if (dirs) {
    const rows = {};
    for (const p of paths.slice(0, 5)) for (let d = p; d; d = parent(d)) if (dirs.has(d)) rows[d] = dirs.get(d);
    if (Object.keys(rows).length) out.dirs = rows;
  }
  if (limited) out.limited = true;
  return out;
}

// What one side knew about a file: its box (staged, partial, unstaged, conflict, clean), or, from
// the index alone (box null), only whether something of it is staged. undefined: can't say.
const BOXES = new Set(["staged", "partial", "unstaged", "conflict", "clean"]);
const CLEAN = { box: "clean", staged: false }, NOT_STAGED = { box: null, staged: false };
function known(v) {
  if (v == null) return CLEAN;
  if (BOXES.has(v)) return { box: v, staged: v === "staged" || v === "partial" };
  if (v[1] === "*") return v[0] === "U" ? { box: "conflict", staged: false } : { box: null, staged: true };
  const box = stageState(v);
  return { box, staged: box === "staged" || box === "partial" };
}
const gitSide = (g, sc, p) => (g[p] !== undefined ? known(g[p]) : covers(sc.full, p) ? CLEAN : inScope(sc, p) ? NOT_STAGED : undefined);
const screenSide = (s, p) => (s?.files[p] !== undefined ? known(s.files[p]) : !s || s.only || s.limited ? undefined : CLEAN);
const name = (k) => k.box ?? (k.staged ? "staged*" : "unstaged*");
function same(a, b) {
  if (!a || !b) return true;
  if (a.box === "conflict" || b.box === "conflict") return a.box === b.box || !a.box || !b.box;
  return a.box && b.box ? a.box === b.box : a.staged === b.staged;
}

// Where the screen, git and the click parted ways, or null when they agree. Compares box states,
// not git's codes (a tick's guessed code can differ from git's for the same box):
//   stale:   the screen showed something git didn't have at the click (so the click acted on it);
//   strays:  files the write didn't name whose state changed in git (a "different set of files");
//   missed:  a clicked file that didn't end up staged (or unstaged) as the click meant;
//   flicker: a box that changed more than once (ticked, unticked, ticked);
//   end:     a box still disagreeing with git once the reload that should confirm it landed.
export function mismatch(r) {
  const out = {}, add = (k, s) => { const l = (out[k] ??= []); if (l.length < 10) l.push(s); };
  const g0 = r.before?.files, g1 = r.after?.files, sc = r.sc ?? scope(r.paths);
  const keys = (...ms) => [...new Set(ms.flatMap((m) => (m ? Object.keys(m) : [])))].sort();
  if (g0) for (const p of keys(r.screen?.files, g0)) { const s = screenSide(r.screen, p), g = gitSide(g0, sc, p); if (!same(s, g)) add("stale", `${p}: screen ${name(s)}, git ${name(g)}`); }
  if (g0 && g1) for (const p of keys(g0, g1)) if (!covers(r.paths, p)) { const a = gitSide(g0, sc, p), b = gitSide(g1, sc, p); if (!same(a, b)) add("strays", `${p}: ${name(a)} > ${name(b)}`); }
  if (g1 && r.ok && (r.action === "stage" || r.action === "unstage")) for (const p of keys(g0, g1)) if (covers(r.paths, p)) {
    const b = gitSide(g1, sc, p), want = r.stage ? "staged" : "unstaged";
    if (!b || b.box === "conflict") continue;
    if (b.box ? b.box !== "clean" && b.box !== want : !r.stage && b.staged) add("missed", `${p}: git ${name(b)}, wanted ${want}`);
  }
  const display = r.display ?? [], seen = keys(...display.map(([, b]) => b));
  if (r.ok !== false) for (const p of seen) {
    const seq = [screenSide(r.screen, p)?.box, ...display.map(([, b]) => b[p])].filter(Boolean);
    const runs = seq.filter((v, i) => i === 0 || v !== seq[i - 1]);
    if (runs.length > 2) add("flicker", `${p}: ${runs.join(" > ")}`);
  }
  const followed = r.track ?? [...new Set([...seen, ...Object.keys(r.screen?.files ?? {}).filter((p) => covers(r.paths, p))])];
  if (r.confirmed && g1) for (const p of followed) {
    const v = [...display].reverse().find(([, b]) => b[p] !== undefined)?.[1][p] ?? screenSide(r.screen, p)?.box, g = gitSide(g1, sc, p);
    if (v && g && !same(known(v), g)) add("end", `${p}: shows ${v}, git ${name(g)}`);
  }
  return Object.keys(out).length ? out : null;
}

const dt = (a, b) => (a != null && b != null ? b - a : null);
// Local time, to match against "I clicked around 10:15" (t is the exact epoch ms).
const pad = (n, w = 2) => String(n).padStart(w, "0");
const iso = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`; };

// begin() at the click, with what the screen shows (before any tick of its own); before() just
// before the write runs (it reads git, and never throws); end() when the write is done: it reads
// git again and resolves once it has (hold the next write till then, or its effect leaks into this
// one's "after"). saw() whenever the boxes are drawn from new data: it follows each open action's
// boxes until the reload that confirms it (pending: the write's op left the sidebar's ledger;
// startedAt: the viewer's load began after the write ended) or FOLLOW_MS. No timers of its own.
export function makeTracer({ exec, readTextFile, writeTextFile, now = Date.now }, file) {
  const io = { exec, readTextFile, writeTextFile, now };
  let chain = Promise.resolve();
  const queue = (job) => { chain = chain.then(job).catch(() => {}); };
  const open = [];

  async function read(sc, cwd, on) {
    const t = now(), git = (args) => exec("git", [...READ, ...args], { cwd, on, timeout: READ_MS });
    const lit = (ps) => ps.map((p) => `:(literal)${p}`);
    try {
      const [st, ca] = await Promise.all([
        sc.full.length ? git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", ...lit(sc.full)]) : null,
        sc.wide || sc.near.length ? git(["diff", "--cached", "--name-status", "-z", "--no-renames", ...(sc.wide ? [] : ["--", ...lit(sc.near)])]) : null,
      ]);
      for (const r of [st, ca]) if (r && r.code !== 0) throw new Error((r.stderr || `git exited ${r.code}`).trim());
      return { files: { ...(ca ? parseCached(ca.stdout) : {}), ...(st ? parseStatus(st.stdout) : {}) }, ms: now() - t };
    } catch (e) { return { error: String(e).slice(0, 300), ms: now() - t }; }
  }

  const side = (g) => (g ? g.files ?? { error: g.error } : null);
  const actionLine = (r) => ({
    t: r.t0, time: iso(r.t0), ...r.entry, npaths: r.paths.length, screen: r.screen,
    git: { before: side(r.before), after: side(r.after), ...(r.sc.wide ? { index: true } : {}) },
    code: r.code, err: r.err,
    ms: { queue: dt(r.t0, r.readAt), read: r.before?.ms ?? null, write: dt(r.writeAt, r.endAt), after: r.after?.ms ?? null },
    mismatch: mismatch({ ...r, display: [], confirmed: false }),
  });

  function finish(r, t) {
    open.splice(open.indexOf(r), 1);
    const confirm = r.confirmed ? t - r.t0 : null;
    queue(async () => {
      await r.logged;
      const m = mismatch(r), only = m && Object.fromEntries(Object.entries(m).filter(([k]) => k === "flicker" || k === "end"));
      const { who, action, op, paths } = r.entry;
      await save(io, file, { t: r.t0, time: iso(r.t0), kind: "shown", who, action, op, paths, display: r.display, ms: { confirm }, mismatch: only && Object.keys(only).length ? only : null });
    });
  }

  function begin(entry, { cwd, on = null, screen = { files: {} }, heard = false } = {}) {
    const t0 = now();
    for (const r of [...open]) if (t0 - r.t0 > FOLLOW_MS || open.length >= 20) finish(r, t0);
    const paths = entry.paths ?? [], sc = scope(paths), covered = Object.keys(screen.files).filter((p) => covers(paths, p));
    const track = (covered.length ? covered : paths.filter((p) => p !== ".")).slice(0, TRACK), last = {};
    for (const p of track) { const s = screenSide(screen, p); if (s?.box) last[p] = s.box; }
    const r = { entry, t0, paths, stage: entry.stage, action: entry.action, op: entry.op, sc, screen, track, last, display: [], heard, logged: Promise.resolve() };
    open.push(r);
    return {
      async before() { r.readAt = now(); r.before = await read(sc, cwd, on); r.writeAt = now(); },
      end({ code = null, err = null } = {}) {
        r.endAt = now(); r.code = code; r.err = err; r.ok = code === 0 && !err;
        r.logged = read(sc, cwd, on).then((a) => { r.after = a; });
        queue(async () => { await r.logged; await save(io, file, actionLine(r)); });
        return r.logged;
      },
    };
  }

  function saw(files, { pending = null, startedAt = null, only = false } = {}) {
    if (!open.length) return;
    const t = now(), boxes = new Map();
    for (const f of files) boxes.set(f.path, f.stage !== undefined ? f.stage ?? "clean" : stageState(f.xy));
    for (const r of [...open]) {
      const cur = {};
      for (const p of r.track) { const b = boxes.get(p) ?? (only ? undefined : "clean"); if (b !== undefined) cur[p] = b; }
      const here = Object.keys(cur).length > 0;
      if (here && Object.keys(cur).some((p) => cur[p] !== r.last[p])) { if (r.display.length < EVENTS) r.display.push([t - r.t0, cur]); Object.assign(r.last, cur); }
      if (pending) { if (pending.includes(r.op)) r.listed = true; else if (r.listed && (r.heard || r.endAt != null)) r.confirmed = true; }
      else if (here && startedAt != null && r.endAt != null && startedAt >= r.endAt) r.confirmed = true;
      if (r.confirmed || t - r.t0 > FOLLOW_MS) finish(r, t);
    }
  }

  // A diagnostic must never get in the way of the write it watches: anything thrown here is dropped,
  // and a write's handle always resolves (the sidebar's next write waits for end()).
  const idle = { before: async () => {}, end: async () => {} };
  const guard = (fn, fallback) => (...a) => { try { return fn(...a); } catch { return fallback; } };
  return {
    begin: guard((entry, opts) => {
      const h = begin(entry, opts);
      return { before: () => h.before().catch(() => {}), end: guard((done) => h.end(done).catch(() => {}), Promise.resolve()) };
    }, idle),
    saw: guard(saw),
    // A write that isn't ours (the sidebar hearing the viewer): follow its boxes, read nothing.
    heard: guard((entry, opts) => { begin(entry, { ...opts, heard: true }); }),
    // Drop what's past the window now, not only when the next entry is written (call once, at start).
    prune: () => queue(() => save(io, file, null)),
  };
}
