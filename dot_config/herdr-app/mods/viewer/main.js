// Viewer: a herdr pane showing one file, or one file's uncommitted diff (read-only).
// Files and Changes open it through ./open.js; the pane's props hold only an id (vid), and what
// it shows lives in shared "viewer.items"[vid], so the same pane can be pointed at a new file.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { props, shared, setShared, exec, readTextFile, writeTextFile, watchFolder, theme, settings, nextCommand, checking, run, panes, focused } from "herdr";
import { SECTION, countLines, diffRows, sectionAt, conflictLines, capLines, resolveBlock, splitPatch, hunkPatch, hunkApply, sideBySide } from "./diff.js";
import { makeTracer } from "./stagelog.js";
import { signal, latest, since, sameRepo, covers, gitError } from "./signals.js";
import { loads, clampScroll, overlayRows, watchItem, reloadFailed, splitCommand, commandFailed } from "./pane.js";
import { stageState, wantStage, stageArgs, isConflict, hasMarkers } from "./staging.js";
import { clampShift, sideways, thumb, limits, drawShift } from "./hscroll.js";

// A theme colour at a given alpha ("30" hex): works for #rrggbb and #rrggbbaa alike.
const tint = (color, alpha) => /^#[0-9a-f]{6}$/i.test(color) ? color + alpha : /^#[0-9a-f]{8}$/i.test(color) ? color.slice(0, 7) + alpha : color;

// Lines per diff section; a cut section ends with "… N more lines".
const SECTION_LINES = 20000;

const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

// Keep room for spacing marks and give wide glyphs at least two columns.
function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
const rowHeight = size => Math.ceil(size * 1.8), charWidth = size => size * 0.64;
// Room past the longest line when scrolled to the end: the vertical scrollbar sits over the right edge.
const SHIFT_PAD = 16;


export default class Viewer extends View {
  init(_props, cx) {
    this.vid = props()?.vid ?? null; this.id = null; this.code = null; this.text = null;
    this.rows = []; this.lines = null; this.longest = 0; this.gutterChars = 4; this.msg = null;
    // view: the rows drawn — rows (inline), or split (side by side) when the pane is wide enough.
    this.split = null; this.view = []; this.paneWidth = 0;
    // splitX: side by side's sideways offset (px), shared by both halves; splitMax: how far it can go.
    this.splitX = 0; this.splitMax = 0; this.splitCols = { pair: 0, full: 0 };
    // Keyboard: focusable (mod.json), so cmd-h/l (pane.go) sends "focus". A file hands it to the
    // editor (a text cursor, arrow keys); a diff keeps it here and moves a line cursor (j/k, arrows).
    // Enter in Files/Changes opens with focus: true, and the content takes the keyboard once loaded.
    this.handle = cx.focus_handle(); this.dscroll = VirtualListScrollHandle.new(); this.src = `v${Math.random().toString(36).slice(2, 10)}`; this.seenGit = latest(shared("git.changed")); this.dline = 0; this.wantFocus = false; this.loads = loads(); this.keyError = null;
    if (!checking()) cx.spawn(async cx => {
      for (;;) {
        const c = await nextCommand();
        // A command that throws must not end this loop (herdr would swallow it, and the pane would
        // stop answering "focus"): it is said in the header instead, unless a stage failure is there
        // already, and taken off again by the next key command that works.
        try {
          if (c === "focus") this.takeKeys(); else this.command(c);
          if (this.keyError && this.stageError === this.keyError) this.stageError = null;
          this.keyError = null;
        } catch (e) {
          if (!this.stageError || this.stageError === this.keyError) this.stageError = this.keyError = commandFailed(c, e);
        }
        cx.notify();
      }
    });
    if (!checking()) this.trace.prune(); // stage log: drop what is past its window (temporary, stagelog.js)
  }

  // A key command for this mod other than "focus" (keys.json "mod:viewer"): the split keys, which
  // open a terminal in the root of what this pane shows (pane.js).
  command(c) {
    const r = splitCommand(c, { vid: this.vid, item: this.item(), tabs: shared("viewer.tabs"), panes: panes(), focused: focused() });
    if (r) run(r.name, r.args);
  }

  // Give the keyboard to what's shown; if it's still loading, take it when it arrives.
  takeKeys() {
    const it = this.item();
    if (it?.kind === "file" && this.code) { this.wantFocus = false; this.code.focus(); }
    else if (it?.kind === "diff" && this.lines) { this.wantFocus = false; this.handle.focus(); }
    else this.wantFocus = true;
  }

  // Diff keys: j/k and arrows move the line cursor, page up/down a screen, home/end the ends.
  key(e, cx) {
    if (this.item()?.kind !== "diff" || !this.view.length) return;
    const k = e.keystroke, page = Math.max(1, Math.floor((this.dscroll.viewport_size().height || 600) / rowHeight(settings().font_size)) - 1);
    const step = { j: 1, down: 1, k: -1, up: -1, pagedown: page, pageup: -page, home: -Infinity, end: Infinity }[k];
    if (step === undefined) return;
    this.dline = Math.max(0, Math.min(this.view.length - 1, this.dline + step));
    // Moving up brings the row to the top edge: keep one row clear for the pinned section header.
    this.dscroll.scroll_to_item(step < 0 && sectionAt(this.view, this.dline) ? Math.max(0, this.dline - 1) : this.dline);
    this.repaintAfterScroll(cx);
    cx.stop_propagation(); cx.notify();
  }

  // offset() holds the last layout's value: repaint once more after the scroll lands so the
  // pinned header matches what's on screen (one deferred frame, not polling).
  repaintAfterScroll(cx) { cx.timer.after(0, cx => cx.notify()); }

  // The stage log (stagelog.js): dotfiles#99 removes it.
  trace = makeTracer({ exec, readTextFile, writeTextFile }, "/tmp/herdr-stage-viewer.log");
  // Tell the other mods (the Changes sidebar) that git's index changed in this repo, so they refresh
  // now instead of waiting for the folder watch or a timer. We have just reloaded ourselves.
  // Appended to the recent signals (signals.js), so it can't wipe out one not heard yet.
  announce(it, body = {}) { setShared("git.changed", signal(shared("git.changed"), { ...body, root: it.root, on: it.on, src: this.src })); }

  item() { return (shared("viewer.items") ?? {})[this.vid] ?? null; }

  // Called from render: (re)load when the item this pane should show changed.
  sync(cx) {
    const it = this.item(), id = it ? `${it.kind}|${it.on ?? ""}|${it.abs}|${it.n ?? 0}` : null;
    // Another mod staged or committed in this repo: reload what is shown (unchanged content is left alone).
    // Every signal since the last render, not just the newest (two can land in one frame).
    const heard = since(shared("git.changed"), this.seenGit, this.src);
    this.seenGit = heard.seen;
    const mine = it && id === this.id ? heard.items.filter(s => sameRepo(s, it.root, it.on)) : [];
    for (const s of mine) {
      // A write from the sidebar that reached this file and failed says so here too; one that works
      // clears any earlier failure shown here, this pane's own included.
      if (!covers(s.paths, it.rel)) continue;
      this.stageError = s.error || null;
    }
    if (mine.length && it.kind === "diff") cx.timer.after(0, cx => { if (this.id === id) this.load(it, id, cx); });
    if (id === this.id) return;
    this.id = id; this.unwatch(); this.code?.release(); this.code = null; this.text = null; this.lines = null; this.setLines([]); this.msg = null; this.dline = 0; this.stage = null; this.stageError = null; this.raw = null;
    if (!it) return;
    // Only a fresh open: the item is saved, and a restart must not take the keyboard.
    if (it.focus && Date.now() - (it.n ?? 0) < 3000) this.wantFocus = true;
    this.load(it, id, cx);
    this.watch(it, id, cx);
  }

  // The item's folder watches (pane.js).
  // A reload that throws is said in the header (stageError), not swallowed with its task.
  watch(it, id, cx) {
    this.watches = watchItem(cx, it, { exec, watchFolder }, () => this.id === id, (cx) => this.load(it, id, cx),
      (e, cx) => { this.stageError = reloadFailed(e); cx.notify(); });
  }
  // Stop watching the last item's folders (a new item, or none).
  unwatch() { for (const w of this.watches ?? []) w.stop(); this.watches = []; }

  // A load that a later-started one has already overtaken is dropped (pane.js), so a read from
  // before a write can't land last and leave the header checkbox stale.
  load(it, id, cx) {
    const n = this.loads.start(), from = Date.now(); // from: when this load began (stage log)
    cx.spawn(async cx => {
      try {
        if (it.kind === "file") {
          const text = await readTextFile(it.abs, { on: it.on });
          if (this.id !== id || !this.loads.use(n) || text === this.text) return;
          this.text = text; this.code?.release(); this.code = null; this.msg = null;
          if (text === null) { this.msg = "This file is no longer available"; return; }
          if (text.includes("\0")) { this.msg = "Binary file · no text preview"; return; }
          const t = theme(), ext = it.abs.includes(".") ? it.abs.split(".").pop() : "txt";
          this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
            value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
            syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
        } else {
          const { lines, stage, hasHead, raw, patches } = await this.diffLines(it);
          if (this.id !== id || !this.loads.use(n)) return;
          this.patches = patches ?? {}; this.stage = stage; this.hasHead = hasHead; this.raw = raw ?? null; this.ready = this.raw !== null && !hasMarkers(this.raw);
          this.trace.saw([{ path: it.rel, stage }], { only: true, startedAt: from }); // stage log: the box as drawn
          if (this.lines && lines.join("\n") === this.lines.join("\n")) return;
          this.lines = lines; this.setLines(lines.map(l => l.length > 4000 ? l.slice(0, 4000) + "… (line truncated)" : l));
        }
      } catch (e) { if (this.id === id && this.loads.use(n)) this.msg = `Cannot show this ${it.kind === "diff" ? "diff" : "file"} (binary, too large, or unreadable)`; }
      finally { if (this.id === id) { if (this.wantFocus) this.takeKeys(); cx.notify(); } }
    });
  }

  // A diff in up to two sections, each its own git diff: "Staged" (last commit -> index) and
  // "Not staged" (index -> working file). Untracked shows as all added, not staged.
  // Also returns the file's stage state for the header checkbox.
  async diffLines(it) {
    const git = (args) => exec("git", [...READ, ...args], { cwd: it.root, on: it.on });
    const hasHead = (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
    const st = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", it.rel]);
    const patches = {};
    const done = (lines, xy, raw) => ({ lines, stage: xy ? stageState(xy) : null, hasHead, raw, patches });
    const part = async (args, name) => {
      const r = await git(["diff", ...args, "--no-ext-diff", "--no-textconv", "--no-color", "--", it.rel]);
      if (r.code !== 0) throw new Error(r.stderr);
      if (name) patches[name] = splitPatch(r.stdout);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex(l => l.startsWith("@@"));
      return first < 0 ? (r.stdout ? ["No text diff available"] : ["(no text changes)"]) : capLines(all.slice(first), SECTION_LINES);
    };
    if (!st.stdout) return done(["No changes"]);
    const xy = st.stdout.slice(0, 2), x = xy[0], y = xy[1];
    if (isConflict(xy)) {
      const text = await readTextFile(it.abs, { on: it.on }).catch(() => null);
      if (text === null) return done(["Conflicted · the working file is gone or unreadable (deleted on one side?)"], xy);
      // Once no markers are left, one section: the merged file against the last commit, i.e.
      // exactly what Mark resolved stages.
      if (hasHead && !hasMarkers(text)) return done([SECTION + "Resolved · will be staged (compared with last commit)", ...await part(["HEAD"])], xy, text);
      return done(capLines(conflictLines(text.slice(0, 400000)), SECTION_LINES + 1), xy, text);
    }
    if (x === "?") {
      const text = await readTextFile(it.abs, { on: it.on }).catch(() => null);
      if (text === null) return done(["Cannot preview this file (binary, too large, or unreadable)"], xy);
      if (text.includes("\0")) return done(["Binary file · no text diff"], xy);
      return done([SECTION + "Not staged · new file", `@@ -0,0 +1,${countLines(text)} @@`, ...capLines(text.slice(0, 400000).replace(/\n$/, "").split("\n").map(l => `+${l}`), SECTION_LINES)], xy);
    }
    const out = [];
    if (x !== " ") out.push(SECTION + "Staged", ...await part(["--cached"], "staged"));
    if (y !== " ") out.push(SECTION + "Not staged", ...await part([], "unstaged"));
    return done(out.length ? out : ["No changes"], xy);
  }

  // The header checkbox: ticked unstages the file, empty or part-staged stages all of it.
  // The repo watch (here and in Changes) reloads both once git has written the index.
  // A conflicted file's box marks it resolved (stages it), once it has no conflict markers.
  toggleStage(it, cx) {
    if (!this.stage || this.staging) return;
    const id = this.id, stage = wantStage(this.stage), args = stageArgs([it.rel], stage, this.hasHead), resolving = this.stage === "conflict";
    this.staging = true; this.stageError = null;
    const t0 = Date.now(), before = this.stage, op = `v${this.vid}-${t0}`; let code = null, err = null, failed = null;
    const log = this.trace.begin({ who: "viewer", action: stage ? "stage" : "unstage", op, paths: [it.rel], stage, args }, { cwd: it.root, on: it.on, screen: { files: { [it.rel]: before }, only: true } });
    // The tree ticks now, not when git finishes; the op id lets it match the "done" signal below.
    if (!resolving) setShared("git.stage", signal(shared("git.stage"), { root: it.root, on: it.on, paths: [it.rel], stage, op, src: this.src }));
    cx.spawn(async cx => {
      try {
        if (resolving && hasMarkers(await readTextFile(it.abs, { on: it.on }).catch(() => "") ?? "")) throw new Error("still has conflict markers");
        await log.before(); // git's answer for this file just before the write (stage log)
        const r = await exec("git", args, { cwd: it.root, on: it.on }); code = r.code;
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      } catch (e) { err = String(e); failed = `${stage ? "Stage" : "Unstage"} failed: ${gitError(e)}`; if (this.id === id) this.stageError = failed; }
      finally { log.end({ code, err }); this.staging = false;
        // Always tell the sidebar, after a failure or a switch to another file too: its tick must
        // not outlive the write, and a failure shows there even when this pane has moved on.
        this.announce(it, { paths: [it.rel], op, ok: err === null, error: failed });
        if (this.id === id) this.load(it, id, cx); cx.notify(); }
    });
  }

  // Resolve one conflict block with one side (or both). Writes only if the file still holds what
  // is shown (writeTextFile's expected text), so an edit made elsewhere is never overwritten.
  useBlock(it, block, choice, cx) {
    const next = this.raw === null ? null : resolveBlock(this.raw, block, choice);
    if (next === null || it.on) return;
    const id = this.id;
    this.stageError = null;
    cx.spawn(async cx => {
      try { await writeTextFile(it.abs, next, this.raw); }
      catch { if (this.id === id) { this.stageError = "File changed since it was shown · reloaded"; this.load(it, id, cx); } }
      cx.notify();
    });
  }

  // One hunk: stage it (Not staged), unstage it (Staged), or discard it from the working file
  // (Not staged, after a second click). git apply refuses if the file moved on since it was shown.
  applyHunk(it, row, action, cx) {
    const patch = hunkPatch(this.patches?.[row.staged ? "staged" : "unstaged"] ?? { header: [], hunks: [] }, row.hunk);
    if (!patch || this.staging) return;
    const key = `${row.staged}-${row.hunk}`;
    if (action === "discard" && this.confirm !== key) {
      this.confirm = key;
      cx.timer.after(4000, cx => { if (this.confirm === key) { this.confirm = null; cx.notify(); } });
      return cx.notify();
    }
    this.confirm = null;
    const { flags, index, stage } = hunkApply(action), id = this.id;
    this.staging = true; this.stageError = null;
    const t0 = Date.now(), op = `v${this.vid}-${t0}`; let code = null, err = null, failed = null;
    const log = this.trace.begin({ who: "viewer", action: `hunk-${action}`, op, paths: [it.rel], hunk: row.hunk }, { cwd: it.root, on: it.on, screen: { files: { [it.rel]: this.stage }, only: true } });
    // A hunk that writes the index says so before it starts, as a file stage does, but with no tick
    // (the file isn't staged whole): the sidebar's Commit waits for the "done" below (the op id).
    if (index) setShared("git.stage", signal(shared("git.stage"), { root: it.root, on: it.on, paths: [it.rel], stage, op, tick: false, src: this.src }));
    cx.spawn(async cx => {
      try {
        await log.before();
        const r = await exec("sh", ["-c", `printf %s "$1" | git apply ${flags.join(" ")} -`, "sh", patch], { cwd: it.root, on: it.on }); code = r.code;
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      } catch (e) { err = String(e); failed = `${action[0].toUpperCase() + action.slice(1)} failed: ${gitError(e)}`; if (this.id === id) this.stageError = `${failed} · reloaded`; }
      finally { log.end({ code, err }); this.staging = false;
        this.announce(it, { paths: [it.rel], ...(index ? { op, ok: err === null } : {}), error: failed }); // always: see toggleStage
        if (this.id === id) this.load(it, id, cx); cx.notify(); }
    });
  }

  // Replace the whole working file with one side (git checkout --ours / --theirs). It stays
  // conflicted until its box is ticked.
  takeSide(it, side, cx) {
    const id = this.id;
    this.stageError = null;
    let failed = null;
    cx.spawn(async cx => {
      try {
        const r = await exec("git", ["checkout", `--${side}`, "--", `:(literal)${it.rel}`], { cwd: it.root, on: it.on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      } catch (e) { failed = `Take ${side} failed: ${gitError(e)}`; if (this.id === id) this.stageError = failed; }
      finally { this.announce(it, { paths: [it.rel], error: failed }); if (this.id === id) this.load(it, id, cx); cx.notify(); }
    });
  }

  setLines(lines) {
    this.rows = diffRows(lines);
    this.gutterChars = Math.max(4, String(Math.max(0, ...this.rows.map(row => Math.max(row.number ?? 0, row.oldNumber ?? 0)))).length);
    // null when no section pairs up (say, only a new file): the inline view, full width.
    this.split = sideBySide(this.rows);
    this.view = this.rows;
    // Widest text in columns, each row measured once: inline's (all rows), and in side by side the
    // halves' (lines that were paired) and full-width rows' (kept as the same objects: a whole-file
    // section, or notes like "\ No newline").
    const kept = new Set(this.split ?? []), cols = { pair: 0, full: 0 };
    let longest = 0;
    for (const row of this.rows) {
      const n = displayColumns(row.text);
      longest = Math.max(longest, n);
      if (!this.split || row.kind === "#" || row.kind === "@") continue;
      const paired = (row.kind === "+" || row.kind === "-" || row.kind === " ") && !kept.has(row);
      cols[paired ? "pair" : "full"] = Math.max(cols[paired ? "pair" : "full"], n);
    }
    this.longest = longest; this.splitCols = cols;
    // Another file starts at the left edge; a reload of the same one keeps its place.
    if (this.shiftFor !== this.id) { this.shiftFor = this.id; this.splitX = 0; }
  }

  // Sideways wheel or trackpad over side by side moves both halves' text (sideways() decides what
  // counts). Vertical scrolling is left to the list; a purely sideways event is kept from it.
  scrollSideways(e, cx) {
    const { dx, stop } = sideways(e, this.splitMax);
    if (stop) cx.stop_propagation();
    if (!dx) return;
    const x = clampShift(this.splitX + dx, this.splitMax);
    if (x !== this.splitX) { this.splitX = x; cx.notify(); }
  }

  // Side by side's code text: no … truncation; the cell clips and the text moves left by the offset.
  shifted(text, x) { return h_flex().flex_1().min_w(0).overflow_hidden().whitespace_nowrap().child(div().flex_none().ml(-x).child(text)); }

  // Side by side when each half fits at least 48 columns of code with its number and sign (it fits
  // the usual ~1000px viewer); else inline. Above that the halves share the pane and grow with it.
  halfWidth(size) { return Math.ceil(48 * charWidth(size)) + this.gutter(size) + this.signWidth(size) + 20; }
  pickView(size) { return this.split && this.paneWidth >= 2 * this.halfWidth(size) + 1 ? this.split : this.rows; }

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 2; }
  // The -/+ column after the line number: a margin decoration, not part of the text.
  signWidth(size) { return Math.ceil(charWidth(size)); }

  // One row; if building it throws, a red row says why rather than the whole list going blank.
  safeRow(row, t, size, cur) {
    try { return this.diffRow(row, t, size, cur); }
    catch (e) { return div().w_full().px(12).h(rowHeight(size)).flex_none().truncate().text_color(t.ansi1).child(`row error: ${String(e)}`); }
  }

  diffRow({ kind, number, text, staged, conflict, label, left, right }, t, size, cur) {
    const height = rowHeight(size);
    // Side by side: old file left, new file right. An unpaired line faces a faintly striped empty cell.
    if (kind === "pair") {
      const half = (cell) => {
        if (!cell) return div().flex_1().min_w(0).h_full().overflow_hidden().whitespace_nowrap().bg(tint(t.foreground, "06")).text_color(tint(t.foreground, "1c")).child("╱".repeat(400));
        const shade = { "+": t.ansi2, "-": t.ansi1 }[cell.kind];
        return h_flex().flex_1().min_w(0).h_full().gap(10).items_center().when(Boolean(shade), (e) => e.bg(tint(shade, "48")))
          .child(div().w(this.gutter(size)).flex_none().text_right().text_color(t.dim).child(cell.number === undefined ? "" : String(cell.number)))
          .child(div().w(this.signWidth(size)).flex_none().text_color(cell.kind === "+" ? t.ansi2 : t.ansi1).child(cell.kind === " " ? "" : cell.kind))
          .child(this.shifted(cell.text, this.shift?.pair ?? 0));
      };
      return h_flex().w_full().h(height).flex_none().when(cur, (e) => e.bg(t.selected))
        .child(half(left)).child(div().w(1).h_full().flex_none().bg(t.border)).child(half(right));
    }
    // A section header (Staged / Not staged / Conflicted); also drawn pinned at the top while its section scrolls.
    if (kind === "#") return div().w_full().px(12).h(height).flex_none().flex().items_center().bg(cur ? t.selected : t.raised).border_b(1).border_color(t.border)
      .text_color(text.startsWith("Conflicted") ? t.ansi1 : text.startsWith("Resolved") ? t.ansi2 : staged ? t.ansi2 : t.ansi3).child(text);
    if (kind === "@") return div().w_full().px(12).h(height).flex_none().truncate().bg(cur ? t.selected : t.raised).text_color(t.dim)
      .child(conflict ? `line ${/\+(\d+)/.exec(text)?.[1] ?? ""}` : text);
    // Conflict view: each side has a coloured bar down its left edge; marker lines become labels.
    const side = { "<": t.ansi4, ">": t.ansi5, "|": t.dim }[kind];
    if (kind === "!") {
      // The marker line itself, in its side's colour: <<<<<<< ours (blue), ||||||| base (dim),
      // ======= the split (both colours), >>>>>>> theirs (magenta).
      const c = { ours: t.ansi4, base: t.dim, theirs: t.ansi5, end: t.ansi5 }[label?.side] ?? t.muted;
      const tag = { ours: "current", base: "original", end: "incoming" }[label?.side];
      // Strong marker rows (like headers around the block) need near-white text; same-hue text vanishes into them.
      const base = label?.side === "base";
      const row = h_flex().w_full().h(height).flex_none().gap(10).items_center().bg(cur ? t.selected : tint(c, "b3"))
        .child(div().w(3).h_full().flex_none().bg(label?.side === "theirs" ? t.ansi4 : c))
        .child(div().w(this.gutter(size) - 13).flex_none().text_right().text_color(base ? t.dim : tint(t.foreground, "b3")).child(number === undefined ? "" : String(number)))
        .child(div().w(this.signWidth(size)).flex_none())
        .child(div().flex_none().font_semibold().text_color(base ? c : t.foreground).child(text))
        .when(Boolean(tag), (e) => e.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(base ? t.dim : tint(t.foreground, "cc")).child(tag)));
      return row;
    }
    const shade = { "+": t.ansi2, "-": t.ansi1 }[kind] ?? side ?? null;
    return h_flex().w_full().h(height).flex_none().gap(10).when(Boolean(shade), (e) => e.bg(tint(shade, side ? "4c" : "48"))).when(kind === "|", (e) => e.text_color(t.dim).italic()).when(cur, (e) => e.bg(t.selected))
      .when(Boolean(side), (e) => e.child(div().w(3).h_full().flex_none().bg(side)))
      .child(div().w(this.gutter(size) - (side ? 13 : 0)).flex_none().text_right().text_color(side && kind !== "|" ? tint(t.foreground, "b3") : t.dim).child(number === undefined ? "" : String(number)))
      .child(div().w(this.signWidth(size)).flex_none().text_color(kind === "+" ? t.ansi2 : t.ansi1).child(kind === "+" || kind === "-" ? kind : ""))
      // Inline, the whole diff scrolls sideways natively; a full-width row in side by side shifts with the halves.
      .child(this.shift === null ? div().flex_1().min_w(0).truncate().child(text) : this.shifted(text, this.shift.full));
  }

  // Use … buttons for each conflict block whose <<<<<<< row is on screen. Drawn over the list
  // (handlers can't be registered on virtual-list rows), lined up with their row.
  blockButtons(it, t, size) {
    if (this.raw === null || it?.on || this.stage !== "conflict") return [];
    const h = rowHeight(size), top = this.scrollTop(h), view = this.dscroll.viewport_size().height || 4000, out = [];
    for (const { i, y } of overlayRows(this.view.length, h, top, view)) {
      const label = this.view[i].label;
      if (label?.side !== "ours") continue;
      const button = (id, text, choice) => div().id(`${id}-${label.block}`).px(6).rounded(4).border_1().border_color(t.border).bg(t.background).text_size(11).text_color(t.foreground).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => this.useBlock(it, label.block, choice, cx)).child(text);
      out.push(h_flex().absolute().top(y).right(14).h(h).gap(6).items_center()
        .child(button("use-ours", "Keep current", "ours"))
        .child(button("use-theirs", "Take incoming", "theirs"))
        .child(button("use-both", "Keep both", "both")));
    }
    return out;
  }

  // The scroll offset, held to what the content can really scroll (pane.js).
  scrollTop(h) { return clampScroll(this.dscroll.offset().y, this.view?.length ?? 0, h, this.dscroll.viewport_size().height); }

  hunkButtons(it, t, size) {
    if (!this.rows || this.stage === "conflict" || !this.patches) return [];
    const h = rowHeight(size), top = this.scrollTop(h), view = this.dscroll.viewport_size().height || 4000, out = [];
    for (const { i, y } of overlayRows(this.view.length, h, top, view)) {
      const row = this.view[i];
      if (row.kind !== "@" || row.hunk === undefined || !this.patches[row.staged ? "staged" : "unstaged"]?.hunks[row.hunk]) continue;
      const button = (action, text, color) => div().id(`hunk-${action}-${row.staged}-${row.hunk}`).px(6).rounded(4).border_1().border_color(color ?? t.border).bg(t.background).text_size(11).text_color(color ?? t.foreground).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => this.applyHunk(it, row, action, cx)).child(text);
      const confirming = this.confirm === `${row.staged}-${row.hunk}`;
      out.push(h_flex().absolute().top(y).right(14).h(h).gap(6).items_center()
        .when(row.staged, e => e.child(button("unstage", "Unstage")))
        .when(!row.staged, e => e.child(button("stage", "Stage")).child(button("discard", confirming ? "Really discard?" : "Discard", confirming ? t.ansi1 : undefined))));
    }
    return out;
  }

  // The header of the section the top visible row is in.
  stickyHeader(size) { return sectionAt(this.view, Math.floor(this.scrollTop(rowHeight(size)) / rowHeight(size))); }

  render(cx) {
    this.sync(cx);
    const t = theme(), it = this.item(), font = settings(), size = font.font_size, focused = this.handle.is_focused();
    this.view = this.pickView(size); this.dline = Math.min(this.dline, Math.max(0, this.view.length - 1));
    const split = this.view !== this.rows;
    // The sideways offset: back to the left edge when the layout flips, re-clamped every render so a
    // resize or a font-size change never leaves it past the end.
    if (split !== this.wasSplit) { this.wasSplit = split; this.splitX = 0; }
    const fixed = this.gutter(size) + this.signWidth(size) + 20, cw = charWidth(size), halfCode = (this.paneWidth - 1) / 2 - fixed;
    // Halves and full-width rows each stop at their own end; the larger limit bounds the offset.
    const lim = split ? limits({ pair: { content: this.splitCols.pair * cw + SHIFT_PAD, visible: halfCode }, full: { content: this.splitCols.full * cw + SHIFT_PAD, visible: this.paneWidth - fixed } }) : null;
    this.splitMax = lim?.max ?? 0;
    this.splitX = clampShift(this.splitX, this.splitMax);
    this.shift = lim && { pair: drawShift(this.splitX, lim.pair), full: drawShift(this.splitX, lim.full) };
    const bar = lim && thumb(this.splitX, lim.max, lim.visible, this.paneWidth);
    const header = h_flex().h(30).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border).text_size(12)
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(it ? it.rel : ""))
      .when(it?.kind === "diff" && this.stage === "conflict" && !this.ready, el => {
        const button = (id, text, side) => div().id(id).px(6).rounded(4).border_1().border_color(t.border).text_size(11).text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover))
          .on_click((_e, cx) => this.takeSide(it, side, cx)).child(text);
        return el.child(button("take-ours", "Keep all current", "ours")).child(button("take-theirs", "Take all incoming", "theirs"));
      })
      .when(Boolean(this.stageError), el => el.child(div().max_w(260).truncate().text_color(t.ansi1).child(this.stageError)))
      // One control: the file's box and a word for it, one click target. A ready conflict's box is
      // empty (nothing is staged yet) and ticking it marks the file resolved.
      .when(it?.kind === "diff" && Boolean(this.stage), el => {
        const ready = this.stage === "conflict" && this.ready, state = ready ? "unstaged" : this.stage;
        const word = ready ? "Mark resolved" : { staged: "Staged", partial: "Part staged", conflict: "Conflicted", unstaged: "Not staged" }[state];
        const color = state === "conflict" ? t.ansi1 : ready ? t.foreground : state === "unstaged" ? t.dim : t.accent;
        return el.child(h_flex().id("viewer-stage").flex_none().gap(5).items_center().px(6).py(1).rounded(4).cursor_pointer().hover(s => s.bg(t.hover))
          .when(ready, e => e.border_1().border_color(t.ansi2))
          .on_click((_e, cx) => this.toggleStage(it, cx))
          .child(svg(`mods/viewer/check-${{ staged: "on", partial: "part", conflict: "conflict" }[state] ?? "off"}.svg`).size(14).text_color(color))
          .child(div().text_size(11).text_color(ready ? t.foreground : t.muted).child(word)));
      });
    const message = (m) => div().p(12).text_color(t.dim).child(m);
    let body;
    if (!it) body = message("Nothing to show · open a file from Files or Changes");
    else if (this.msg) body = message(this.msg);
    else if (it.kind === "file") body = this.code ? Editor.new(this.code).font_family(font.font_family).text_size(size).flex_1().min_h(0) : message("Loading file…");
    else body = !this.lines ? message("Loading changes…") : div().id("viewer-body").flex_1().min_h(0).relative().font_family(font.font_family ?? "JetBrains Mono").text_size(size)
      // The pane's width picks inline or side by side, live as it is resized.
      // Sizes arrive in window px; widths here are in the px the script writes.
      .on_size_change((sz, cx) => { const w = sz.width / (settings().zoom || 1); if (Math.abs(w - this.paneWidth) >= 1) { this.paneWidth = w; cx.notify(); } })
      .child(div().id("viewer-diff-x").size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(split ? 300 : Math.max(300, this.longest * charWidth(size) + this.gutter(size) + this.signWidth(size) + 30)).h_full().child(v_virtual_list("viewer-diff", this.view.length, rowHeight(size), (i) => String(i),
          (range) => this.view.slice(range.start, range.end).map((row, j) => this.safeRow(row, t, size, focused && range.start + j === this.dline))).track_scroll(this.dscroll).size_full())))
      // Side by side scrolls sideways through this layer: painted after the list, it hears the wheel
      // first and lets it go on. The thumb along the bottom shows there's more and where you are.
      .when(split, el => el.child(div().id("viewer-split-x").absolute().inset_0().on_scroll_wheel((e, cx) => this.scrollSideways(e, cx))))
      .when(Boolean(bar), el => el.child(div().absolute().bottom(2).left(bar.left).w(bar.width).h(3).rounded(2).bg(tint(t.foreground, "50"))))
      .children(this.blockButtons(it, t, size))
      .children(this.hunkButtons(it, t, size))
      .when(this.stickyHeader(size), el => el.child(div().absolute().top_0().left_0().right_0().child(this.diffRow(this.stickyHeader(size), t, size, false))))
      .child(Scrollbar.vertical("viewer-diff").viewport_from_layout().absolute().inset_0())
      // Repaint the pinned header as the list moves: wheel/trackpad, or dragging the scrollbar.
      .on_scroll_wheel((_e, cx) => { cx.notify(); this.repaintAfterScroll(cx); })
      .on_mouse_move((e, cx) => { if (e.pressed_button === "left") cx.notify(); });
    return v_flex().id("viewer").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx)).size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13).child(header).child(body);
  }
}
