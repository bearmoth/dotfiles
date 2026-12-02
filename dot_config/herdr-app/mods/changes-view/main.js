import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, Scrollbar, ScrollHandle } from "gpui-base";
import { openInViewer } from "./open.js";
import { focusStops, nextStop, commitsOnSubmit, mergeMessage, mergeBox, commitRequest, queuedCommit, stagedSnapshot, notCommitted, withWhy, stopOf, failNote, leftInBox } from "./commitbox.js";
import { ledger, issue, settle, bump, land, shown, hearAll, writing } from "./optimistic.js";
import { makeTracer } from "./stagelog.js";
import { signal, latest, since, gitError } from "./signals.js";
import { extraWatch, watcher, ignorable } from "./watch.js";
import { stageState, combine, wantStage, stageArgs, stagedCount, hasMarkers, writePaths } from "./staging.js";
// Stock Changes, but picking a file opens its diff in the tab's viewer pane (mods/viewer)
// instead of inside this panel. Nothing opens until you pick a file. The files show as a tree
// (folders expanded by default; a folder holding only one folder shares its row: "a/b").
import { spaces, panes, focused, exec, readTextFile, writeTextFile, watchFolder, theme, run, shared, setShared, nextCommand, checking } from "herdr";

// The folder each tab last showed. While a mod pane (the viewer) is focused, keep showing that
// tab's folder; a tab not seen yet falls back to one of its terminals. (Keyed by tab, not
// space: switching tabs while the viewer is focused must not carry another tab's folder over.)
const lastByTab = new Map();
function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const all = panes(), pane = f?.pane ? all.find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  if (pane?.mod) {
    const seen = lastByTab.get(f.tab);
    if (seen) return seen;
    const term = all.find(p => p.tab === f.tab && !p.mod && p.cwd);
    if (term) return { cwd: term.cwd, on, space: space?.id };
  }
  const here = { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
  if (f?.tab) lastByTab.set(f.tab, here);
  return here;
}
// The panel's root: the git project root when the folder is inside a repo, else the folder
// itself, so moving around inside a repo doesn't reset the panel. Looked up once per folder;
// until the answer arrives, key() is null and the panel keeps what it shows. Checked again in
// the background (keeping the cached answer meanwhile) when the panel gains the keyboard or its
// folder watch fires, so a `git init` or a removed .git is picked up without polling.
const roots = new Map(), resolving = new Set();
const rootId = (l) => `${l.on ?? ""}|${l.cwd}`;
function resolveRoot(l, cx, again = false) {
  const id = rootId(l);
  if (!l.cwd || resolving.has(id) || (roots.has(id) && !again)) return;
  resolving.add(id);
  cx.spawn(async cx => {
    let root = l.cwd;
    try {
      const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: l.cwd, on: l.on });
      if (r.code === 0 && r.stdout.trim()) root = r.stdout.trim();
    } catch { /* not a repo, or git missing: the folder itself */ }
    const changed = roots.get(id) !== root;
    roots.set(id, root); resolving.delete(id);
    if (changed) cx.notify();
  });
}
function key() {
  const l = location(), root = l.cwd ? roots.get(rootId(l)) : null;
  return root === undefined ? null : JSON.stringify({ root, on: l.on, space: l.space });
}
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

// Changed files as nested folders: { dirs: Map(name -> node), files: [{ name, file }] }.
function tree(files) {
  const top = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let n = top;
    for (const p of parts.slice(0, -1)) {
      if (!n.dirs.has(p)) n.dirs.set(p, { dirs: new Map(), files: [] });
      n = n.dirs.get(p);
    }
    n.files.push({ name: parts[parts.length - 1], file: f });
  }
  // Each folder's checkbox: the combined state of every file under it.
  const fill = (n) => { const all = [...n.files.map(x => x.file.stage), ...[...n.dirs.values()].map(fill)]; return (n.stage = combine(all)); };
  fill(top);
  return top;
}
const byName = (a, b) => a[0].localeCompare(b[0]);
let writeCount = 0;
export default class Changes extends View {
  init(_props, cx) {
    this.gitFiles = []; this.ledger = ledger(); this.files = []; this.tree = tree([]); this.collapsed = new Set(); this.order = []; this.message = ""; this.drafts = new Map(); this.handle = cx.focus_handle(); this.allHandle = cx.focus_handle(); this.commitHandle = cx.focus_handle(); this.prefilled = new Map(); this.offered = new Map(); this.missed = new Map(); this.pending = 0; this.reads = 0; this.confirmed = 0; this.src = `s${Math.random().toString(36).slice(2, 10)}`; this.seenGit = latest(shared("git.changed")); this.seenStage = latest(shared("git.stage")); this.scroll = ScrollHandle.new(); this.cursor = null;
    // Keyboard: pane.go (cmd-h/j/k/l) or cmd-g (via tabbar, a shared timestamp) gives this view
    // the keyboard. keys.json "mod:changes-view" routes cmd-h/j/k/l here so leaving repaints at once.
    this.asked = shared("changes-view.focus") ?? 0;
    if (!checking() && Date.now() - this.asked < 2000) this.later(cx);
    if (!checking()) cx.spawn(async cx => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.take();
        // Tab / shift-tab (keys.json mod:changes-view): Stage all, the tree, the message, Commit.
        else if (c === "cycle-focus") this.cycle(1, cx);
        else if (c === "cycle-focus-back") this.cycle(-1, cx);
        else if (c === "go-left") { const pane = focused()?.pane; pane ? run("pane.focus", { pane }) : run("pane.go", { direction: "left" }); }
        else if (c.startsWith("go-")) run("pane.go", { direction: c.slice(3) });
        cx.notify();
      }
    });
    // Multi-line: Enter adds a line; Cmd+Enter (the submit event with `secondary`) commits.
    this.input = TextareaState.new({ placeholder: "Commit message", rows: 1 });
    this.input.set_auto_grow(1, 6);
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (e, cx) => { if (commitsOnSubmit(e)) this.commit(cx); });
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    cx.bind_keys([{ keystroke: "tab", action: "commitbox-next", context: "ChangesPanel" }, { keystroke: "shift-tab", action: "commitbox-prev", context: "ChangesPanel" }]);
    this.refresh(cx);
    cx.timer.every(10000, (cx) => this.refresh(cx));
    if (!checking()) this.trace.prune(); // stage log: drop what is past its window (temporary, stagelog.js)
  }

  // The repo folder, plus its git dir when that is elsewhere (a linked worktree: watch.js).
  watch(root, gitDir, cx) {
    if (this.on || this.watched === root) return;
    this.unwatch(); this.watched = root;
    const changed = (cx) => {
      resolveRoot(location(), cx, true);
      // Our own stage is already followed by a refresh of its own; one more here would double the wait.
      if (this.watched === root && !this.pending) this.refresh(cx);
    };
    this.watches = [root, extraWatch(root, gitDir)].filter(Boolean).map((path) => {
      const w = watcher(watchFolder, path);
      // Agents' worktrees, objects and lock files under .git can't change this status: skip those batches.
      // A failed watch is started again by the next refresh (the 10 s timer at the latest).
      cx.spawn(async (cx) => { try { await w.run((batch) => { if (!ignorable(batch, path, gitDir)) changed(cx); }); } catch { if (this.watched === root) this.watched = null; } });
      return w;
    });
  }
  unwatch() { for (const w of this.watches ?? []) w.stop(); this.watches = []; this.watched = null; }

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context) {
    return this.context === context && (key() ?? context.key) === context.key;
  }

  refresh(cx) {
    resolveRoot(location(), cx);
    const next = key();
    if (next === null) return; // root still being looked up
    const { root: cwd, on } = JSON.parse(next); // "cwd" below is the panel's root
    if (next !== this.context?.key) {
      // Each folder keeps its own unsent commit message, so switching tabs doesn't lose it.
      if (this.context) this.drafts.set(this.context.key, this.message);
      this.context = { key: next }; this.root = null; this.gitFiles = []; this.ledger = ledger(); this.again = false; this.files = []; this.tree = tree([]); this.collapsed = new Set(); this.open = null;
      this.message = this.drafts.get(next) ?? ""; this.input.set_value(this.message); this.merging = false; this.error = null; this.note = null; this.info = null; this.unwatch(); this.limited = false;
      this.loading = false; this.confirmed = 0;
    }
    // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
    // A commit ends with a refresh of its own.
    if (!cwd || this.busy) return;
    // Asked again mid-refresh (the watch saw lazygit or an agent, a write finished): what changed may
    // have landed after this refresh read it, so run once more when it lands rather than drop it.
    if (this.loading) { this.again = true; return; }
    // Each read is numbered: a queued commit runs only on git's answer from a read begun after the press.
    const context = this.context, from = this.ledger.gen, read = ++this.reads;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel", "--absolute-git-dir"], { cwd, on });
        if (!this.current(context)) return;
        if (top.code !== 0) { this.root = null; this.gitFiles = []; this.show(); this.open = null; this.error = "Not a git repository"; this.confirmed = read; return; }
        const [root, gitDir] = top.stdout.trim().split("\n"), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        // Independent reads run together: the repo-wide ones (status, diff) dominate a big repo.
        const [status, head, headDiff] = await Promise.all([
          git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]),
          git(["rev-parse", "--verify", "HEAD"]),
          git(["diff", "HEAD", "--numstat", "-z", "--no-renames"]),
        ]);
        if (status.code !== 0) throw new Error(status.stderr);
        // Already stale (one of our writes finished meanwhile): skip the reads below, run again.
        if (this.current(context) && this.ledger.gen !== from) { this.again = true; return; }
        const stats = {};
        const results = head.code === 0 ? [headDiff] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const files = [];
        const entries = status.stdout.split("\0").filter(Boolean);
        for (const entry of entries.slice(0, 1000)) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          const s = conflict ? "U" : fresh ? "?" : xy.includes("D") ? "D" : xy.includes("A") ? "A" : "M";
          const stat = stats[path] ?? { add: 0, del: 0 };
          files.push({ path, status: s, fresh, xy, stage: stageState(xy), ...stat });
        }
        // Conflicted files leave the tree for the Conflicts group; "ready" once no markers are left.
        for (const f of files) if (f.stage === "conflict") {
          const text = await readTextFile(`${root}/${f.path}`, { on }).catch(() => null);
          f.ready = text !== null && !hasMarkers(text);
        }
        const mergeHead = await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"]), merging = mergeHead.code === 0;
        // A merge in progress: git has already written its message (MERGE_MSG). Offer it once per
        // merge, and only into an empty box, so a draft is never overwritten.
        let fromGit = null;
        if (merging && this.prefilled.get(context.key) !== mergeHead.stdout.trim()) {
          const path = await git(["rev-parse", "--path-format=absolute", "--git-path", "MERGE_MSG"]);
          if (path.code === 0) fromGit = { id: mergeHead.stdout.trim(), text: mergeMessage(await readTextFile(path.stdout.trim(), { on }).catch(() => null)) };
        }
        if (!this.current(context)) return;
        // One of our writes finished while git was read: this answer may predate it.
        const landed = land(this.ledger, from, Date.now());
        if (!landed.apply) { this.again = true; return; }
        this.ledger = landed.ledger;
        if (!merging) this.prefilled.delete(context.key);
        else if (fromGit) this.prefilled.set(context.key, fromGit.id);
        // Fill the box for a new merge; clear it again, unless edited, once the merge is over.
        const box = mergeBox({ merging, fromGit, offered: this.offered.get(context.key), message: this.message });
        if (box.offered === undefined) this.offered.delete(context.key); else this.offered.set(context.key, box.offered);
        if (box.message !== null) { this.message = box.message; this.input.set_value(box.message); }
        // A conflicted file that left git status entirely was resolved (here, in the viewer, or in a
        // terminal) to exactly the last commit's content: say so rather than let it vanish.
        const gone = this.files.filter(f => f.stage === "conflict" && !files.some(n => n.path === f.path)).map(f => f.path);
        if (gone.length) this.info = `${gone.join(", ")}: resolved · same as the last commit, so nothing to stage`;
        this.root = root; this.on = on; this.hasHead = head.code === 0; this.merging = merging; this.gitFiles = files; this.show(); this.limited = entries.length > 1000; this.error = null; this.confirmed = read;
        this.watch(root, gitDir, cx);
        if (this.open && !this.files.some((f) => f.path === this.open)) this.open = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally { if (this.context === context) { this.loading = false; if (this.again) { this.again = false; this.refresh(cx); } this.flushCommit(cx); } cx.notify(); }
    });
  }

  // What the boxes show: git's last answer plus our writes it hasn't confirmed (optimistic.js).
  show() {
    this.files = shown(this.gitFiles, this.ledger); this.tree = tree(this.files.filter(f => f.stage !== "conflict"));
    this.trace.saw(this.files, { pending: this.ledger.ops.map((o) => o.id) }); // stage log: the boxes as drawn
  }

  // The stage log (stagelog.js): dotfiles#99 removes it.
  trace = makeTracer({ exec, readTextFile, writeTextFile }, "/tmp/herdr-stage-sidebar.log");
  // Tell the viewer (and any other copy) that git's index changed in this repo: it reloads the diff it shows.
  // Appended to the recent signals (signals.js), so it can't wipe out one this copy hasn't heard yet.
  announce(root, on, body = {}) { setShared("git.changed", signal(shared("git.changed"), { ...body, root, on, src: this.src })); }

  // Take the keyboard from a timer callback: focus() is refused while rendering.
  later(cx) { cx.timer.after(0, cx => { this.take(); cx.notify(); }); }

  // Cursor lands on the open diff's file if it's a visible row, else stays, else the first row.
  // this.order is the rows of the last render (folders and files, top to bottom).
  take() {
    this.handle.focus();
    const has = (p) => this.order.some(r => r.path === p);
    if (this.open && has(this.open)) this.cursor = this.open;
    else if (!this.cursor || !has(this.cursor)) this.cursor = this.order[0]?.path ?? null;
    this.reveal();
  }

  reveal() { const i = this.order.findIndex(r => r.path === this.cursor); if (i >= 0) this.scroll.scroll_to_item(i); }

  toggle(path) { this.collapsed.has(path) ? this.collapsed.delete(path) : this.collapsed.add(path); }

  // Where the keyboard is: Stage all, the tree, the message box or the Commit button.
  stop() { return stopOf({ typing: this.typing, all: this.allHandle.is_focused(), commit: this.commitHandle.is_focused(), hasStageAll: this.canStageAll() }); }
  canStageAll() { return this.files.some(f => f.stage !== "conflict"); }
  // "no", or "commit" / "wait": either way Commit queues, "wait" while a refresh or a stage write runs.
  // A commit queued in this folder counts as busy, so a second Cmd+Enter doesn't queue another.
  // (One queued in a folder since left is dropped when this folder's refresh ends.)
  queuedHere() { return Boolean(this.queued) && this.queued.context === this.context; }
  commitInputs() {
    return { message: this.message, staged: stagedCount(this.files), merging: this.merging, conflicts: this.conflictsUnder("").length, root: this.root,
      busy: this.busy || this.queuedHere(), loading: this.loading,
      // pending: our writes, in any folder (a switch starts a new ledger, but the write runs on).
      writing: writing(this.ledger) || this.pending > 0, sameFolder: this.context?.key === (key() ?? this.context?.key) };
  }
  commitState() { return commitRequest(this.commitInputs()); }
  // Enabled during a refresh too: pressing it then queues the commit rather than doing nothing.
  canCommit() { return this.commitState() !== "no"; }
  // Tab (dir 1) and shift-tab (dir -1).
  cycle(dir, cx) {
    const to = nextStop(focusStops({ hasStageAll: this.canStageAll() }), this.stop(), dir);
    if (to === "tree") this.take(); else if (to === "message") this.input.focus(); else if (to === "all") this.allHandle.focus(); else this.commitHandle.focus();
    // The buttons and the tree raise no focus event of their own, so redraw (ring, tree cursor) now.
    cx.notify();
  }

  // j/k move the cursor without opening anything. Enter opens a file's diff or toggles a folder;
  // l expands a collapsed folder; h collapses an open one, else moves to the parent folder's row.
  key(e, cx) {
    const stop = this.stop(), k = e.keystroke;
    if (stop === "message") return;
    // On a button, Enter or space presses it; the tree's keys stay out of the way.
    if (stop !== "tree") {
      if (k === "enter" || k === "space") { stop === "all" ? this.stageAll(cx) : this.commit(cx); cx.stop_propagation(); cx.notify(); }
      return;
    }
    const i = this.order.findIndex(r => r.path === this.cursor), r = this.order[i];
    if (k === "j" || k === "down" || k === "k" || k === "up") {
      const next = Math.max(0, Math.min(this.order.length - 1, i < 0 ? 0 : i + (k === "j" || k === "down" ? 1 : -1)));
      this.cursor = this.order[next]?.path ?? null; this.reveal();
    } else if (k === "l") {
      if (r?.dir && this.collapsed.has(r.path)) this.toggle(r.path);
    } else if (k === "h") {
      if (!r) return;
      if (r.dir && !this.collapsed.has(r.path)) this.toggle(r.path);
      else if (r.parent) { this.cursor = r.parent; this.reveal(); }
    } else if (k === "space") {
      if (r) this.toggleRow(r, cx);
    } else if (k === "enter") {
      if (!r) return;
      r.dir ? this.toggle(r.path) : this.pick(r.path, cx);
    } else return;
    cx.stop_propagation(); cx.notify();
  }

  checkbox(id, state, t, onToggle) {
    const icon = { staged: "on", partial: "part", conflict: "conflict" }[state] ?? "off";
    return div().id(id).flex_none().cursor_pointer().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onToggle(cx); })
      .child(svg(`mods/changes-view/check-${icon}.svg`).size(14).text_color(state === "conflict" ? t.ansi1 : state === "unstaged" ? t.dim : t.accent));
  }

  // Rows for one folder's contents: folders first, then files, each by name. A folder holding
  // only one folder shares its row ("a/b"), so deep paths don't push every change far right.
  // Every row's checkbox sits at its right edge, so they form one column whatever the depth;
  // the name truncates before it. pr(10) keeps the boxes clear of the scrollbar overlay.
  rows(node, prefix, depth, parent, out, t, focusedNow) {
    for (const [name, d] of [...node.dirs].sort(byName)) {
      let label = name, path = prefix ? `${prefix}/${name}` : name, n = d;
      while (!n.files.length && n.dirs.size === 1) { const [[c, cd]] = n.dirs; label += `/${c}`; path += `/${c}`; n = cd; }
      const open = !this.collapsed.has(path), cur = focusedNow && this.cursor === path;
      this.order.push({ path, dir: true, parent }); this.dirStates.set(path, n.stage);
      out.push(h_flex().id(`change-dir-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(10).gap(7).items_center().rounded(7).cursor_pointer()
        .border_1().border_color(cur ? t.accent : "#00000000").hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { this.cursor = path; this.toggle(path); cx.notify(); })
        .child(svg(`mods/changes-view/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
        .child(svg("mods/changes-view/folder.svg").size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(label))
        .child(this.checkbox(`check-dir-${path}`, n.stage, t, cx => this.toggleRow({ path, dir: true }, cx))));
      if (open) this.rows(n, path, depth + 1, path, out, t, focusedNow);
    }
    for (const { name, file: f } of [...node.files].sort((a, b) => a.name.localeCompare(b.name))) out.push(this.fileRow(f, name, depth, parent, t, focusedNow));
    return out;
  }

  // The Conflicts group above the tree: every conflicted file by its full path, so none hide in
  // a collapsed folder. They join the tree once marked resolved.
  conflictRows(t, focusedNow) {
    const list = this.files.filter(f => f.stage === "conflict").sort((a, b) => a.path.localeCompare(b.path));
    if (!list.length) return [];
    return [
      div().px(8).pt(4).pb(2).text_size(10).font_semibold().text_color(t.ansi1).child(`CONFLICTS · ${list.length}`),
      ...list.map(f => this.fileRow(f, f.path, 0, null, t, focusedNow)),
      div().mx(8).my(6).h(1).bg(t.border),
    ];
  }

  fileRow(f, name, depth, parent, t, focusedNow) {
      const shown = this.open === f.path, cur = focusedNow && this.cursor === f.path, box = f.stage === "conflict" && f.ready ? "unstaged" : f.stage;
      this.order.push({ path: f.path, dir: false, parent });
      return h_flex().id(`change-${f.path}`).h(28).flex_none().pl(8 + depth * 18).pr(10).gap(7).items_center().rounded(7).cursor_pointer()
        .border_1().border_color(cur ? t.accent : "#00000000").when(shown, (e) => e.bg(t.selected)).hover((s) => s.bg(shown ? t.selected : t.hover))
        .on_click((_e, cx) => this.pick(f.path, cx))
        .child(div().w(12).flex_none())
        .child(div().flex_1().min_w(0).truncate().child(name))
        // A conflict with no markers left: its empty box marks it resolved. flex_none: the name
        // truncates first, never these.
        .when(f.stage === "conflict" && f.ready, (e) => e.child(div().flex_none().text_size(10).text_color(t.ansi2).child("ready")))
        .when(f.add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
        .when(f.del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${f.del}`)))
        .child(div().w(12).flex_none().text_right().text_size(11).text_color(f.status === "A" || f.status === "?" ? t.ansi2 : f.status === "D" || f.status === "U" ? t.ansi1 : t.blocked).child(f.status))
        .child(this.checkbox(`check-${f.path}`, box, t, cx => this.toggleRow({ path: f.path, dir: false }, cx)));
  }

  // Show a file's diff in the viewer pane (the row stays highlighted) and hand it the keyboard.
  pick(path, cx) {
    this.open = path; this.cursor = path; this.note = null; this.info = null;
    openInViewer({ kind: "diff", abs: `${this.root}/${path}`, rel: path, root: this.root, on: this.on }, cx, cx => cx.timer.after(200, cx => cx.notify()), true);
    cx.notify();
  }

  // One stage or unstage write, then a refresh (the folder watch would bring one too).
  // Writes run one at a time (git holds .git/index.lock while writing); a commit waits for them.
  stage(paths, stage, cx, row = null) {
    if (!this.root || !paths.length || this.busy) return;
    const root = this.root, on = this.on, context = this.context, args = stageArgs(paths, stage, this.hasHead);
    const before = this.writes; let done; this.writes = new Promise((r) => (done = r));
    this.note = null; this.info = null;
    const t0 = Date.now(); let code = null, err = null, failed = null;
    const op = `s${++writeCount}`;
    // Stage log: what was clicked, and what the boxes showed then, before this write's own tick.
    const log = this.trace.begin({ who: "sidebar", action: stage ? "stage" : "unstage", op, paths, stage, args: args.slice(0, 6), row }, { cwd: root, on, files: this.files, dirs: this.dirStates, limited: this.limited });
    // Tick (or untick) the boxes now: a prediction, shown until a refresh after the write confirms it.
    this.ledger = issue(this.ledger, { id: op, paths, stage, t: t0 }); this.show();
    this.pending++; cx.notify();
    cx.spawn(async (cx) => {
      try {
        await before;
        await log.before(); // stage log: git's answer for these paths just before the write (a cheap read)
        const r = await exec("git", args, { cwd: root, on }); code = r.code;
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      } catch (e) { err = String(e); failed = `${stage ? "Stage" : "Unstage"} failed: ${gitError(e)}`; if (this.current(context)) this.note = failed; }
      finally { log.end({ code, err }); done(); this.pending--;
        // A failed write drops its tick at once; a good one waits for the refresh below to confirm it.
        // (After a folder switch the ledger is a new one, and this only bumps its counter.)
        this.ledger = settle(this.ledger, op, code === 0 && err === null); this.show();
        this.announce(root, on, { paths: paths.slice(0, 40), error: failed }); this.refresh(cx); cx.notify(); }
    });
  }

  // The viewer is about to write (tick its file now) or has written (settle that, refresh): optimistic.js.
  heard(starts, ends, cx) {
    const h = hearAll(this.ledger, starts, ends, this.root, this.on, Date.now());
    if (!h) return;
    // Stage log: follow the boxes of a viewer write from before its tick, and how it ended.
    this.trace.heard(this.ledger.ops, h.ledger.ops, ends, { files: this.files, dirs: this.dirStates, limited: this.limited });
    this.ledger = h.ledger; this.show();
    // A write that failed in the viewer shows here too (Phil may have moved on to another file);
    // the next one that works clears it.
    if (h.note) this.note = this.heardNote = h.note;
    else if (h.note === null && this.note && this.note === this.heardNote) this.note = this.heardNote = null;
    if (h.refresh) this.refresh(cx);
    cx.notify();
  }

  // Conflicted files under a folder ("" = the whole repo).
  conflictsUnder(dir) { return this.files.filter(f => f.stage === "conflict" && (!dir || f.path.startsWith(dir + "/"))).map(f => f.path); }

  // A row's checkbox (click or space): ticked unstages, empty or part-staged stages everything
  // under it, conflicts left out. A conflicted file's box marks it resolved, once it has no markers.
  toggleRow(r, cx) {
    const state = r.dir ? this.dirStates.get(r.path) : this.files.find(f => f.path === r.path)?.stage;
    if (!state) return;
    if (state === "conflict") {
      if (!r.dir) return this.resolve(r.path, cx);
    }
    this.stage(r.dir ? writePaths(this.files, r.path) : [r.path], wantStage(state), cx, { path: r.path, dir: Boolean(r.dir), state });
  }

  // Mark a conflicted file resolved (stage it), unless it still has conflict markers.
  resolve(path, cx) {
    const root = this.root, on = this.on, context = this.context;
    cx.spawn(async (cx) => {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (!this.current(context)) return;
      if (text !== null && hasMarkers(text)) { this.note = `${path}: still has conflict markers`; cx.notify(); return; }
      this.stage([path], true, cx, { path, dir: false, state: "conflict", resolve: true });
    });
  }

  // Header button: stage every change, or unstage all when everything is already staged.
  // Conflicted files are always left out.
  stageAll(cx) { if (this.files.some(f => f.stage !== "conflict")) this.stage(writePaths(this.files, ""), this.tree.stage !== "staged", cx, { all: true, state: this.tree.stage }); }

  // Run the queued commit once git's answer from after the press is in (called as each refresh ends).
  // One dropped because Phil switched folders leaves a note for that folder, shown when he's back.
  flushCommit(cx) {
    if (this.queued) {
      const asked = this.queued; this.queued = null;
      // The message is the one at the press: what Phil types while it waits is for the next commit.
      // lookingUp: no read was begun after the press. With a commit allowed, only one thing stops a
      // refresh from starting its read: the folder in focus has no known root yet (at the press, or
      // when the read running then had landed). A read that was begun and not confirmed (it failed,
      // or its answer was thrown away) is not this.
      const inputs = { ...this.commitInputs(), message: asked.message, lookingUp: this.reads === asked.after };
      const next = queuedCommit({ sameVisit: asked.context === this.context, loading: this.loading, state: commitRequest(inputs), confirmed: this.confirmed > asked.after, stagedThen: asked.staged, stagedNow: stagedSnapshot(this.files, this.merging) });
      if (next === "wait") this.queued = asked;
      else if (next === "commit") this.runCommit(cx, asked.message);
      else if (next === "drop") this.missed.set(asked.context.key, notCommitted(next, inputs));
      else this.note = withWhy(this.note, notCommitted(next, inputs)); // a stage that failed meanwhile keeps its reason
    }
    const missed = this.missed.get(this.context?.key);
    if (missed) { this.missed.delete(this.context.key); this.note = missed; }
  }

  // Commit (button or Cmd+Enter). Always queued: the boxes may be behind git (a write from before a
  // folder switch, a viewer hunk, a terminal), so it runs only once a read begun now still finds
  // staged what Phil sees (flushCommit). A stage or refresh still running is waited for first.
  // Known gap: a write nothing here has heard of that lands between that read and the commit.
  // The message is taken now, with the press: the box stays editable while the commit waits.
  commit(cx) {
    this.message = this.input.value(); // the box itself: its change event for the last key may not have come yet
    if (this.commitState() === "no") return;
    this.queued = { context: this.context, staged: stagedSnapshot(this.files, this.merging), after: this.reads, message: this.message }; this.note = null;
    this.refresh(cx); // a read that starts now; one already running runs again when it lands
    if (!this.loading) this.flushCommit(cx); // no read could start: refuse out loud, not wait silently
    cx.notify();
  }

  // `pressed`: the box's text when Commit was pressed. That is what's committed, and all that is
  // cleared afterwards: text typed since stays (leftInBox). The folder's text is in the box while
  // the folder is shown (also on a later visit: Phil left and came back), else in its kept draft.
  runCommit(cx, pressed) {
    const root = this.root, on = this.on, context = this.context, message = pressed.trim();
    // No wait for a refresh in flight: the counter bumps at the commit's start and end throw away
    // any refresh that spans it (optimistic.js), and the refresh in finally brings git's answer.
    this.busy = true; this.note = null; this.ledger = bump(this.ledger);
    cx.spawn(async (cx) => {
      try {
        // Only what's staged: nothing is added here, so a part-staged file commits only its staged part.
        await this.writes;
        const r = await exec("git", ["commit", "-m", message], { cwd: root, on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        // The box itself is read, not this.message: a key pressed just now may not have reached it yet.
        const here = this.context?.key === context.key;
        const now = here ? this.input.value() : this.drafts.get(context.key) ?? "";
        const left = leftInBox(pressed, now);
        if (here) { this.message = left; if (left !== now) this.input.set_value(left); }
        if (!here && left) this.drafts.set(context.key, left); else this.drafts.delete(context.key);
      } catch (e) { if (this.context?.key === context.key) this.note = failNote(e); } // shown in its folder, also on a later visit
      finally { this.busy = false; this.ledger = bump(this.ledger); if (this.commitHandle.is_focused()) this.take(); this.announce(root, on); this.refresh(cx); cx.notify(); }
    });
    cx.notify();
  }

  render(cx) {
    resolveRoot(location(), cx);
    const k = key();
    if (k !== null && k !== this.context?.key) this.refresh(cx);
    // cmd-g (tabbar) asks for the keyboard through a shared timestamp: this view may have been hidden.
    // The viewer staged something: refresh now, not when the folder watch or the timer gets round to it.
    // Both signals carry their repo: a write in another repo leaves this view alone.
    // Every signal since the last render is heard, not just the newest (two can land in one frame).
    const starts = since(shared("git.stage"), this.seenStage, this.src), ends = since(shared("git.changed"), this.seenGit, this.src);
    this.seenStage = starts.seen; this.seenGit = ends.seen;
    if (starts.items.length || ends.items.length) cx.timer.after(0, cx => this.heard(starts.items, ends.items, cx));
    const asked = shared("changes-view.focus") ?? 0;
    if (asked !== this.asked) { this.asked = asked; this.later(cx); }
    // Stage all went away while it had the keyboard (everything committed): hand it to the tree.
    if (this.allHandle.is_focused() && !this.canStageAll()) this.later(cx);
    const focusedNow = this.handle.is_focused();
    if (focusedNow && !this.wasFocused) resolveRoot(location(), cx, true); // just gained the keyboard
    this.wasFocused = focusedNow; this.order = []; this.dirStates = new Map();
    const t = theme(), add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const conflicts = this.conflictsUnder("").length, staged = stagedCount(this.files), enabled = this.canCommit(), stop = this.stop();
    const header = () => h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border);
    const list = v_flex().id("changes-list-col").size_full().min_h(0)
      .child(header()
        .child(div().font_semibold().child("Changes"))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(`${this.files.length} files`))
        .child(div().flex_1()).child(div().text_size(11).text_color(t.ansi2).child(`+${add}`)).child(div().text_size(11).text_color(t.ansi1).child(`−${del}`))
        .when(this.canStageAll(), el => el.child(div().id("stage-all").track_focus(this.allHandle).px(8).py(2).rounded(6).border_1().border_color(stop === "all" ? t.accent : t.border).text_size(11).text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover))
          .on_click((_e, cx) => this.stageAll(cx)).child(this.pending ? "Staging…" : (this.tree.stage === "staged" ? "Unstage all" : "Stage all") + (conflicts ? ` (${conflicts} conflict${conflicts === 1 ? "" : "s"} skipped)` : "")))))
      // overflow_y_scrollbar() wraps the list, so its flex sizing never reached the panel's layout.
      .child(div().flex_1().min_h(44).relative()
        .child(v_flex().id("changes-list").absolute().inset_0().overflow_y_scroll().track_scroll(this.scroll).p(6).children(this.conflictRows(t, focusedNow)).children(this.rows(this.tree, "", 0, null, [], t, focusedNow)).when(!this.files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : this.root ? "No uncommitted changes" : "No folder")))))
        .child(Scrollbar.vertical("changes-list").absolute().inset_0()))
      .when(this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      .when(Boolean(this.note), (e) => e.child(div().px(10).py(6).text_size(11).text_color(t.ansi1).child(this.note)))
      .when(Boolean(this.info) && !this.note, (e) => e.child(div().px(10).py(6).text_size(11).text_color(t.muted).child(this.info)))
      // Message box over Commit button, each the full sidebar width.
      .child(v_flex().flex_none().p(10).gap(8).border_t(1).border_color(t.border)
        .child(div().id("commit-message").w_full().min_h(32).px(10).py(6).rounded(8).border_1().border_color(stop === "message" ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Textarea.new(this.input).text_size(12).text_color(t.foreground)))
        .child(div().id("commit").track_focus(this.commitHandle).w_full().h(32).px(14).flex().items_center().justify_center().rounded(8).border_1().border_color(stop === "commit" ? t.accent : "#00000000").bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx) => this.commit(cx)).child(this.busy || this.queuedHere() ? "Committing…" : conflicts ? `Resolve ${conflicts} conflict${conflicts === 1 ? "" : "s"} first` : this.merging ? "Commit merge" : staged ? `Commit ${staged} file${staged === 1 ? "" : "s"}` : "Commit")));
    // Arrived before the tree had rows (e.g. the panel was just shown): place the cursor now.
    if (focusedNow && !this.order.some(r => r.path === this.cursor)) this.cursor = this.order[0]?.path ?? null;
    return v_flex().id("changes").key_context("ChangesPanel").on_action("commitbox-next", (_e, cx) => this.cycle(1, cx)).on_action("commitbox-prev", (_e, cx) => this.cycle(-1, cx)).size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.stop() !== "tree") { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); return; }
        if (e.key === "tab" && this.stop() === "message") { this.cycle(e.modifiers?.shift ? -1 : 1, cx); cx.stop_propagation(); cx.notify(); return; }
        this.key(e, cx);
      })
      .child(list);
  }
}
