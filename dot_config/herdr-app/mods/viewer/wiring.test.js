// The viewer's signals around a hunk write, driven in node with herdr and gpui faked (the fakes
// are changes-view's: ../changes-view/testing). Only what main.js tells the sidebar is checked:
// no rendering, no real git, no real diff. Needs Node 22.15+ or 23.5+ (module.registerHooks).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const stub = (f) => new URL(`../changes-view/testing/${f}`, import.meta.url).href;
const stubs = { herdr: stub("herdr.js"), "gpui-kit": stub("gpui.js"), "gpui-base": stub("gpui.js") };
registerHooks({ resolve: (spec, context, next) => (stubs[spec] ? { url: stubs[spec], shortCircuit: true } : next(spec, context)) });
const { default: Viewer } = await import("./main.js");
const { world, reset, release, shared, setShared, send } = await import("../changes-view/testing/herdr.js");
const { runtime } = await import("../changes-view/testing/gpui.js");
const { history } = await import("./signals.js");

const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };
const it = { kind: "diff", root: "/A", abs: "/A/a.js", rel: "a.js", on: null };
// A viewer showing a.js's diff, with one hunk in each section, as load() would have left it.
async function boot() {
  reset({ "/A": { "a.js": "MM" } }); world.props = { vid: "v1" };
  const rt = runtime(), v = new Viewer();
  rt.call((cx) => v.init({}, cx));
  const patch = { header: ["diff --git a/a.js b/a.js", "--- a/a.js", "+++ b/a.js"], hunks: [["@@ -1 +1 @@", "-old", "+new"]] };
  v.id = "shown"; v.patches = { staged: patch, unstaged: patch }; v.stage = "partial";
  const sent = (key) => history(shared(key)).map(({ n, src, ...body }) => body);
  return { v, rt, sent, hunk: (staged, action) => rt.call((cx) => v.applyHunk(it, { staged, hunk: 0 }, action, cx)),
    done() { assert.deepEqual(rt.errors.map(String), [], "no error in a spawned task"); } };
}

test("staging a hunk: the sidebar is told before git apply runs (no tick), and told it's done with the same op", async () => {
  const ui = await boot();
  world.hold.add("apply"); ui.hunk(false, "stage"); await settle();
  const [start] = ui.sent("git.stage");
  assert.deepEqual({ ...start, op: "op" }, { root: "/A", on: null, paths: ["a.js"], stage: true, tick: false, op: "op" });
  assert.deepEqual(ui.sent("git.changed"), [], "not done yet");
  release("apply"); await settle();
  assert.deepEqual(ui.sent("git.changed"), [{ root: "/A", on: null, paths: ["a.js"], op: start.op, ok: true, error: null }]);
  assert.match(world.log.find((l) => l.cmd === "apply").script, /git apply --cached -$/);
  ui.done();
});

test("unstaging a hunk: the same, as an unstage", async () => {
  const ui = await boot();
  ui.hunk(true, "unstage"); await settle();
  assert.equal(ui.sent("git.stage")[0].stage, false); assert.equal(ui.sent("git.stage")[0].tick, false);
  assert.equal(ui.sent("git.changed")[0].op, ui.sent("git.stage")[0].op);
  assert.match(world.log.find((l) => l.cmd === "apply").script, /git apply --cached -R -$/);
  ui.done();
});

test("a hunk git refuses: the done signal says it failed, with the reason", async () => {
  const ui = await boot();
  world.fail.add("apply"); ui.hunk(false, "stage"); await settle();
  const [end] = ui.sent("git.changed");
  assert.equal(end.ok, false); assert.equal(end.op, ui.sent("git.stage")[0].op);
  assert.match(end.error, /^Stage failed: /);
  ui.done();
});

test("discarding a hunk (second click) writes only the working file: no start signal, and a done with no op", async () => {
  const ui = await boot();
  ui.hunk(false, "discard"); await settle(); // the first click only asks
  assert.equal(world.log.some((l) => l.cmd === "apply"), false);
  ui.hunk(false, "discard"); await settle();
  assert.deepEqual(ui.sent("git.stage"), []);
  assert.deepEqual(ui.sent("git.changed"), [{ root: "/A", on: null, paths: ["a.js"], error: null }]);
  assert.match(world.log.find((l) => l.cmd === "apply").script, /git apply -R -$/);
  ui.done();
});

test("a hunk in a folder on another machine: the signals carry the machine, so that folder's sidebar hears them", async () => {
  const ui = await boot();
  ui.rt.call((cx) => ui.v.applyHunk({ ...it, on: "box" }, { staged: false, hunk: 0 }, "stage", cx)); await settle();
  assert.equal(ui.sent("git.stage")[0].on, "box"); assert.equal(ui.sent("git.changed")[0].on, "box");
  assert.equal(world.log.find((l) => l.cmd === "apply").on, "box");
  ui.done();
});

// A split from the diff pane (dotfiles#65 C16).
test("the split key in the focused diff pane opens a terminal in the repo it shows, not wherever herdr would start one", async () => {
  const ui = await boot();
  setShared("viewer.items", { v1: it }); setShared("viewer.tabs", { t1: "v1" });
  world.panes = [{ pane: "p-term", tab: "t1", cwd: "/elsewhere" }, { pane: "p-view", tab: "t1", mod: "viewer" }];
  world.focused = { pane: "p-view", tab: "t1" };
  ui.v.command("split-down");
  assert.deepEqual(world.ran, [{ name: "terminal.open", args: { folder: "/A", place: "down" } }]);
  ui.done();
});

test("the split key reaching the tab's viewer while herdr has a terminal focused: herdr's own split runs", async () => {
  const ui = await boot();
  setShared("viewer.items", { v1: it }); setShared("viewer.tabs", { t1: "v1" });
  world.panes = [{ pane: "p-term", tab: "t1", cwd: "/elsewhere" }, { pane: "p-view", tab: "t1", mod: "viewer" }];
  world.focused = { pane: "p-term", tab: "t1" };
  ui.v.command("split-down");
  assert.deepEqual(world.ran, [{ name: "pane.split", args: { direction: "down" } }]);
  ui.done();
});

// The same, through the key command loop init starts (not under `herdr-app check`).
async function live() {
  reset({ "/A": { "a.js": "MM" } }); world.props = { vid: "v1" }; world.checking = false;
  const rt = runtime(), v = new Viewer();
  rt.call((cx) => v.init({}, cx)); await settle();
  setShared("viewer.items", { v1: it }); setShared("viewer.tabs", { t1: "v1" });
  world.panes = [{ pane: "p-term", tab: "t1", cwd: "/elsewhere" }, { pane: "p-view", tab: "t1", mod: "viewer" }];
  world.focused = { pane: "p-view", tab: "t1" };
  return { v, rt, done() { assert.deepEqual(rt.errors.map(String), [], "no error in a spawned task"); } };
}

test("a split key command arriving from herdr is carried out, and the loop goes on to the next command", async () => {
  const ui = await live();
  send("split-right"); await settle();
  send("split-down"); await settle();
  assert.deepEqual(world.ran, [{ name: "terminal.open", args: { folder: "/A", place: "right" } }, { name: "terminal.open", args: { folder: "/A", place: "down" } }]);
  ui.done();
});

test("a split herdr refuses is said in the header, and the pane still answers focus afterwards", async () => {
  const ui = await live();
  world.fail.add("run"); send("split-down"); await settle();
  assert.equal(ui.v.stageError, "Split failed: terminal.open: no such folder");
  ui.v.wantFocus = false; send("focus"); await settle();
  assert.equal(ui.v.wantFocus, true, "the command loop is still running");
  ui.done();
});

test("a split that works after one herdr refused clears the failure from the header; a stage failure is left alone", async () => {
  const ui = await live();
  world.fail.add("run"); send("split-down"); await settle();
  assert.match(ui.v.stageError, /^Split failed: /);
  world.fail.clear(); send("split-down"); await settle();
  assert.equal(ui.v.stageError, null); assert.equal(world.ran.length, 1);
  ui.v.stageError = "Stage failed: index.lock held (git busy?) · try again";
  send("split-right"); await settle();
  assert.equal(ui.v.stageError, "Stage failed: index.lock held (git busy?) · try again");
  ui.done();
});

test("a focus command that throws is not called a split failure, and the loop goes on", async () => {
  const ui = await live();
  const takeKeys = ui.v.takeKeys; ui.v.takeKeys = () => { throw new Error("no handle"); };
  send("focus"); await settle();
  assert.equal(ui.v.stageError, "Key command failed: no handle");
  ui.v.takeKeys = takeKeys; send("focus"); await settle();
  assert.equal(ui.v.stageError, null, "the next key command that works clears it");
  send("split-down"); await settle();
  assert.equal(world.ran.length, 1);
  ui.done();
});

test("a key command that fails doesn't replace a stage failure already in the header", async () => {
  const ui = await live();
  ui.v.stageError = "Stage failed: index.lock held (git busy?) · try again";
  world.fail.add("run"); send("split-down"); await settle();
  assert.equal(ui.v.stageError, "Stage failed: index.lock held (git busy?) · try again");
  world.fail.clear(); send("split-down"); await settle();
  assert.equal(ui.v.stageError, "Stage failed: index.lock held (git busy?) · try again");
  ui.done();
});

test("a plain file shown in the viewer (from Files): the split opens in the root it was opened from", async () => {
  const ui = await live();
  setShared("viewer.items", { v1: { kind: "file", root: "/some/folder", abs: "/some/folder/notes.txt", rel: "notes.txt", on: null } });
  send("split-right"); await settle();
  assert.deepEqual(world.ran, [{ name: "terminal.open", args: { folder: "/some/folder", place: "right" } }]);
  ui.done();
});

test("a stage failure that replaced a split failure in the header is not cleared by the next key command", async () => {
  const ui = await live();
  world.fail.add("run"); send("split-down"); await settle();
  ui.v.stageError = "Stage failed: index.lock held (git busy?) · try again"; // a stage click since
  world.fail.clear(); send("split-down"); await settle();
  assert.equal(ui.v.stageError, "Stage failed: index.lock held (git busy?) · try again");
  ui.done();
});

test("a second key command failure replaces the first in the header", async () => {
  const ui = await live();
  world.fail.add("run"); send("split-down"); await settle();
  const takeKeys = ui.v.takeKeys; ui.v.takeKeys = () => { throw new Error("no handle"); };
  send("focus"); await settle();
  assert.equal(ui.v.stageError, "Key command failed: no handle");
  ui.v.takeKeys = takeKeys;
  ui.done();
});
