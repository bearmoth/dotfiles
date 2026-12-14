// open.js's focusPane, with herdr faked (testing/herdr.js) and a cx whose timer is run by hand.
// It can't show where herdr's pane.go really lands, or whether the viewer then holds the keyboard:
// that is checked by hand in the app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const stub = (f) => new URL(`./testing/${f}`, import.meta.url).href;
registerHooks({ resolve: (spec, context, next) => (spec === "herdr" ? { url: stub("herdr.js"), shortCircuit: true } : next(spec, context)) });
const { focusPane, openInViewer, SETTLE_MS } = await import("./open.js");
const { world, reset } = await import("./testing/herdr.js");

// A tab with a terminal (p1) and a viewer (pv); the panel has the keyboard, herdr's focused pane is p1.
function tab() {
  reset({});
  world.panes = [{ pane: "p1", tab: "t1", terminal: "a" }, { pane: "pv", tab: "t1", mod: "viewer", terminal: null }];
  world.focused = { pane: "p1", tab: "t1" };
  const timers = [];
  return { timers, cx: { timer: { after: (ms, f) => timers.push({ ms, f }) } } };
}
const names = () => world.ran.map((r) => `${r.name} ${JSON.stringify(r.args)}`);

test("a viewer pane gets the keyboard by pane.go, not pane.focus", () => {
  const { cx, timers } = tab();
  focusPane("pv", cx);
  assert.deepEqual(names(), ['pane.go {"direction":"left"}']);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, SETTLE_MS);
});

test("when pane.go landed on the viewer, nothing more runs", () => {
  const { cx, timers } = tab();
  focusPane("pv", cx);
  world.focused = { pane: "pv", tab: "t1" };
  timers[0].f(cx);
  assert.deepEqual(names(), ['pane.go {"direction":"left"}']);
});

test("when pane.go landed elsewhere, pane.focus still takes the keyboard to the viewer", () => {
  const { cx, timers } = tab();
  focusPane("pv", cx);
  world.focused = { pane: "p1", tab: "t1" };
  timers[0].f(cx);
  assert.deepEqual(names(), ['pane.go {"direction":"left"}', 'pane.focus {"pane":"pv"}']);
});

test("a viewer pane herdr already has focused (a fresh split) is left alone: no flick through the pane beside it", () => {
  const { cx, timers } = tab();
  world.focused = { pane: "pv", tab: "t1" };
  focusPane("pv", cx);
  assert.deepEqual(names(), []);
  assert.equal(timers.length, 0);
});

test("a terminal pane is focused directly, as before", () => {
  const { cx, timers } = tab();
  focusPane("p1", cx);
  assert.deepEqual(names(), ['pane.focus {"pane":"p1"}']);
  assert.equal(timers.length, 0);
});

test("Enter on a file in a tab that has a viewer moves the keyboard by pane.go", () => {
  const { cx } = tab();
  openInViewer({ kind: "diff", abs: "/r/a.md", rel: "a.md", root: "/r" }, cx, null, true);  // makes t1's viewer known
  world.ran.length = 0;
  openInViewer({ kind: "diff", abs: "/r/b.md", rel: "b.md", root: "/r" }, cx, null, true);
  assert.deepEqual(names(), ['pane.rename {"pane":"pv","name":"b.md · changes"}', 'pane.go {"direction":"left"}']);
});

test("a click on a file (no focus) leaves the keyboard where it is", () => {
  const { cx } = tab();
  openInViewer({ kind: "diff", abs: "/r/a.md", rel: "a.md", root: "/r" }, cx, null, true);
  world.ran.length = 0;
  openInViewer({ kind: "diff", abs: "/r/b.md", rel: "b.md", root: "/r" }, cx, null, false);
  assert.deepEqual(names(), ['pane.rename {"pane":"pv","name":"b.md · changes"}']);
});

test("explorer-view's open.js is identical to this one", () => {
  const url = (p) => new URL(p, import.meta.url);
  assert.equal(readFileSync(url("../explorer-view/open.js"), "utf8"), readFileSync(url("./open.js"), "utf8"));
});
