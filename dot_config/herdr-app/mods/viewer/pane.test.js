// node --test mods/viewer  (pure helpers only)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loads, clampScroll, overlayRows, watchItem, reloadFailed, splitCommand, commandFailed } from "./pane.js";

test("loads: one that finishes after a later one was used is thrown away", () => {
  const l = loads();
  const before = l.start(), after = l.start(); // e.g. the watch saw index.lock, then the write ended
  assert.equal(l.use(after), true);
  assert.equal(l.use(before), false); // read the index before the write: stale
});

test("loads: in order, every one is used (a run of watch events can't starve the pane)", () => {
  const l = loads(), a = l.start(), b = l.start(), c = l.start();
  assert.equal(l.use(a), true);
  assert.equal(l.use(b), true);
  assert.equal(l.use(c), true);
});

test("clampScroll: a diff shorter than the pane can't scroll, whatever the wheel counted", () => {
  assert.equal(clampScroll(120, 5, 20, 600), 0);
});

test("clampScroll: a long diff keeps its offset, held to where the last row meets the bottom", () => {
  assert.equal(clampScroll(500, 100, 20, 600), 500);
  assert.equal(clampScroll(3000, 100, 20, 600), 1400);
  assert.equal(clampScroll(-40, 100, 20, 600), 0);
  assert.equal(clampScroll(3000, 100, 20, 0), 2000); // pane size not known yet
});

test("overlayRows: rows on screen, minus the one under the pinned section header", () => {
  assert.deepEqual(overlayRows(10, 20, 0, 100).map((r) => r.i), [1, 2, 3, 4]);
  assert.deepEqual(overlayRows(10, 20, 30, 100), [{ i: 3, y: 30 }, { i: 4, y: 50 }, { i: 5, y: 70 }, { i: 6, y: 90 }]);
  assert.deepEqual(overlayRows(3, 20, 0, 1000).map((r) => r.i), [1, 2]);
  assert.deepEqual(overlayRows(0, 20, 0, 100), []);
});

// herdr's rule for cx: usable only during the call that handed it over. A spawned task gets its own,
// good for as long as the task runs. A task that throws is swallowed, as in herdr.
function host() {
  const make = () => {
    let ok = true;
    const dead = () => { if (!ok) throw new TypeError("cx is no longer valid"); };
    const cx = { notify: dead, spawn(fn) { dead(); Promise.resolve().then(() => fn(make().cx)).catch(() => {}); } };
    return { cx, end: () => { ok = false; } };
  };
  return make();
}
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
// A fake watchFolder: records each path, and fire(path, batch) ends that path's pending watch.
function folders() {
  const pending = new Map(), watched = [];
  const watchFolder = (path) => {
    watched.push(path);
    let resolve; const p = new Promise((r) => { resolve = r; });
    p.cancel = () => resolve([]); pending.set(path, resolve);
    return p;
  };
  return { watchFolder, watched, fire: (path, batch) => pending.get(path)(batch) };
}
const linked = { kind: "diff", root: "/wt", rel: "a.txt" };
const noFault = (e) => { throw new Error(`unexpected fault: ${e}`); };
const exec = async () => ({ code: 0, stdout: "/main/.git/worktrees/wt\n" });

test("watchItem: a diff opened from render (its cx gone before git answers) still watches its folder and git dir", async () => {
  const h = host(), f = folders();
  watchItem(h.cx, linked, { exec, watchFolder: f.watchFolder }, () => true, () => {}, noFault);
  h.end(); // render returned
  await settle();
  assert.deepEqual(f.watched, ["/wt", "/main/.git/worktrees/wt"]);
});

test("watchItem: lazygit's git add (an index write) reloads with a usable cx", async () => {
  const h = host(), f = folders(), reloads = [];
  watchItem(h.cx, linked, { exec, watchFolder: f.watchFolder }, () => true, (cx) => { reloads.push(cx); cx.spawn(() => {}); }, noFault);
  h.end();
  await settle();
  f.fire("/main/.git/worktrees/wt", ["/main/.git/worktrees/wt/index.lock", "/main/.git/worktrees/wt/index"]);
  await settle();
  assert.equal(reloads.length, 1);
});

test("watchItem: nothing starts once the pane shows something else before git answers", async () => {
  const h = host(), f = folders();
  let live = true;
  watchItem(h.cx, linked, { exec, watchFolder: f.watchFolder }, () => live, () => {}, noFault);
  live = false; h.end();
  await settle();
  assert.deepEqual(f.watched, []);
});

test("watchItem: a file item watches its folder at once; remote items aren't watched", async () => {
  const h = host(), f = folders();
  watchItem(h.cx, { kind: "file", root: "/r" }, { exec, watchFolder: f.watchFolder }, () => true, () => {}, noFault);
  assert.equal(watchItem(h.cx, { kind: "diff", root: "/r", on: "box" }, { exec, watchFolder: f.watchFolder }, () => true, () => {}, noFault).length, 0);
  h.end();
  await settle();
  assert.deepEqual(f.watched, ["/r"]);
});

test("watchItem: a reload that throws is reported, not swallowed, and the next change still reloads", async () => {
  const h = host(), f = folders(), faults = [];
  let n = 0;
  watchItem(h.cx, { kind: "file", root: "/r" }, { exec, watchFolder: f.watchFolder }, () => true, () => { if (++n === 1) throw new Error("cx is no longer valid"); }, (e, cx) => { cx.notify(); faults.push(String(e)); });
  h.end();
  await settle();
  f.fire("/r", ["/r/a.txt"]); await settle();
  f.fire("/r", ["/r/a.txt"]); await settle();
  assert.equal(n, 2);
  assert.deepEqual(faults, ["Error: cx is no longer valid"]);
});

test("watchItem: a watch that is refused (the shared pool is full) is not reported as a fault", async () => {
  const h = host(), faults = [];
  const refused = () => { const p = Promise.reject(new Error("too many watched folders")); p.cancel = () => {}; return p; };
  watchItem(h.cx, { kind: "file", root: "/r" }, { exec, watchFolder: refused }, () => true, () => {}, (e) => faults.push(String(e)));
  h.end();
  await settle();
  assert.deepEqual(faults, []);
});

test("watchItem: a fault while a diff's watches are being started (after git answers) is reported too", async () => {
  // The stale-cx bug's own path: the start-up task threw, and herdr swallowed the task's error.
  const f = folders(), faults = [];
  const broken = () => { throw new Error("cx is no longer valid"); };
  // render's cx is dead by then; each task's own cx repaints fine but can't spawn.
  const h = { notify: broken, spawn(fn) { Promise.resolve().then(() => fn({ spawn: broken, notify() {} })).catch(() => {}); } };
  watchItem(h, linked, { exec, watchFolder: f.watchFolder }, () => true, () => {}, (e, cx) => { cx.notify(); faults.push(String(e)); });
  await settle();
  assert.deepEqual(faults, ["Error: cx is no longer valid"]);
});

test("watchItem: a fault after the pane has moved on to something else is not reported there", async () => {
  const h = host(), f = folders(), faults = [];
  let live = true;
  watchItem(h.cx, { kind: "file", root: "/r" }, { exec, watchFolder: f.watchFolder }, () => live, () => { live = false; throw new Error("late"); }, (e) => faults.push(String(e)));
  h.end(); await settle();
  f.fire("/r", ["/r/a.txt"]); await settle();
  assert.deepEqual(faults, []);
});

test("reloadFailed: the header's line for a reload that threw", () => {
  assert.equal(reloadFailed(new Error("cx is no longer valid")), "Reload failed: cx is no longer valid");
  assert.equal(reloadFailed("boom"), "Reload failed: boom");
});

test("watchItem: called with no fault handler it refuses at once, rather than swallow faults later", () => {
  const h = host(), f = folders();
  assert.throws(() => watchItem(h.cx, { kind: "file", root: "/r" }, { exec, watchFolder: f.watchFolder }, () => true, () => {}), /onFault/);
  assert.deepEqual(f.watched, []);
});

test("watchItem: a start-up fault after the pane has moved on is not reported in the file it shows now", async () => {
  const h = host(), f = folders(), faults = [];
  let live = true;
  // git answers with nothing usable, and by then the pane shows another file.
  const odd = async () => { live = false; return { code: 0 }; };
  watchItem(h.cx, linked, { exec: odd, watchFolder: f.watchFolder }, () => live, () => {}, (e) => faults.push(String(e)));
  h.end(); await settle();
  assert.deepEqual(faults, []); assert.deepEqual(f.watched, []);
});

test("watchItem: a diff's reload that throws is reported like a file's (through its git dir watch too)", async () => {
  const h = host(), f = folders(), faults = [];
  watchItem(h.cx, linked, { exec, watchFolder: f.watchFolder }, () => true, () => { throw new Error("boom"); }, (e, cx) => { cx.notify(); faults.push(String(e)); });
  h.end(); await settle();
  f.fire("/main/.git/worktrees/wt", ["/main/.git/worktrees/wt/index"]); await settle();
  assert.deepEqual(faults, ["Error: boom"]);
});

// A split from the diff pane (dotfiles#65 C16): herdr starts a split's terminal in the folder the
// space was made in when the pane split is a mod's, so the viewer opens the terminal itself.
const here = {
  vid: "v1", item: { kind: "diff", root: "/repo", rel: "a.js", on: null },
  tabs: { t1: "v1", t2: "v2" },
  panes: [{ pane: "p-term", tab: "t1", cwd: "/elsewhere" }, { pane: "p-view", tab: "t1", mod: "viewer" }, { pane: "p-other", tab: "t2", mod: "viewer" }],
  focused: { pane: "p-view", tab: "t1" },
};

test("splitCommand: a split from the focused diff pane opens a terminal beside it, in the repo it shows", () => {
  assert.deepEqual(splitCommand("split-down", here), { name: "terminal.open", args: { folder: "/repo", place: "down" } });
  assert.deepEqual(splitCommand("split-right", here), { name: "terminal.open", args: { folder: "/repo", place: "right" } });
});

test("splitCommand: one copy answers, the one that owns the focused tab's viewer", () => {
  assert.equal(splitCommand("split-down", { ...here, vid: "v2" }), null, "another tab's viewer: t1's answers");
  assert.equal(splitCommand("split-down", { ...here, focused: null }), null, "nothing is focused");
  assert.equal(splitCommand("split-down", { ...here, focused: { pane: "p-x", tab: null } }), null, "no tab to go by");
});

test("splitCommand: with no root to give it splits its own pane as herdr would", () => {
  assert.deepEqual(splitCommand("split-down", { ...here, item: null }), { name: "pane.split", args: { direction: "down", pane: "p-view" } });
  assert.deepEqual(splitCommand("split-right", { ...here, item: { kind: "file", rel: "a.js" } }), { name: "pane.split", args: { direction: "right", pane: "p-view" } }, "an item with no root");
});

// The key was taken from herdr's own split, so wherever the viewer can't be sure, herdr's split runs.
test("splitCommand: herdr says another pane of this tab (or none) is focused: herdr's own split, of whatever it has focused", () => {
  assert.deepEqual(splitCommand("split-down", { ...here, focused: { pane: "p-term", tab: "t1" } }), { name: "pane.split", args: { direction: "down" } });
  assert.deepEqual(splitCommand("split-right", { ...here, focused: { pane: null, tab: "t1" } }), { name: "pane.split", args: { direction: "right" } });
});

test("splitCommand: two viewer panes in one tab: it can't tell which is its own, so it splits the focused one plainly", () => {
  const two = { ...here, panes: [...here.panes, { pane: "p-view2", tab: "t1", mod: "viewer" }] };
  assert.deepEqual(splitCommand("split-down", { ...two, focused: { pane: "p-view2", tab: "t1" } }), { name: "pane.split", args: { direction: "down", pane: "p-view2" } });
  assert.deepEqual(splitCommand("split-down", two), { name: "pane.split", args: { direction: "down", pane: "p-view" } }, "never a terminal in what may be the other pane's folder");
});

test("splitCommand: a copy that is in no tab it knows of splits the focused viewer pane, if no copy owns that tab", () => {
  const lost = { ...here, vid: "v9", tabs: { t2: "v2" } };
  assert.deepEqual(splitCommand("split-down", lost), { name: "pane.split", args: { direction: "down", pane: "p-view" } });
  assert.deepEqual(splitCommand("split-down", { ...lost, tabs: undefined }), { name: "pane.split", args: { direction: "down", pane: "p-view" } });
  assert.equal(splitCommand("split-down", { ...lost, tabs: { t1: "v1", t2: "v2" } }), null, "t1's viewer has an owner: that copy answers");
  assert.equal(splitCommand("split-down", { ...lost, focused: { pane: "p-term", tab: "t1" } }), null, "a terminal is focused: not a lost copy's business");
  assert.equal(splitCommand("split-down", { ...here, vid: "v2", tabs: { t2: "v2" } }), null, "a copy that has a tab of its own leaves other tabs alone");
});

test("splitCommand: other commands are not its business", () => {
  assert.equal(splitCommand("focus", here), null);
  assert.equal(splitCommand("split-up", here), null);
});

test("splitCommand: every viewer command keys.json binds is one it answers", () => {
  // The chezmoi template in the repo; the rendered keys.json where the mods are deployed.
  const read = (name) => { try { return readFileSync(new URL(`../../${name}`, import.meta.url), "utf8"); } catch { return null; } };
  const keys = read("keys.json.tmpl") ?? read("keys.json");
  assert.notEqual(keys, null, "keys.json(.tmpl) is beside mods/");
  const bound = [...keys.matchAll(/"viewer\.([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(bound.sort(), ["split-down", "split-right"]);
  for (const c of bound) assert.notEqual(splitCommand(c, here), null, c);
  // In the viewer's own section, and on the very keys that split that way everywhere else.
  assert.ok(keys.includes('"mod:viewer": {'), "the section herdr reads for this mod");
  const viewerKeys = [...keys.matchAll(/^\s*("[^"]+"): "viewer\.split-(right|down)"/gm)];
  assert.equal(viewerKeys.length, 2);
  for (const [, key, way] of viewerKeys) assert.ok(keys.includes(`${key}: "pane.split:${way}"`), `${key} splits ${way} in the global section too`);
});

test("commandFailed: a refused split is named as one; any other key command isn't", () => {
  assert.equal(commandFailed("split-down", new Error("terminal.open: no such folder")), "Split failed: terminal.open: no such folder");
  assert.equal(commandFailed("focus", new Error("boom")), "Key command failed: boom");
});

