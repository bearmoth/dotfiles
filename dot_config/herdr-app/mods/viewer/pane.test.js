// node --test mods/viewer  (pure helpers only)
import { test } from "node:test";
import assert from "node:assert/strict";
import { loads, clampScroll, overlayRows } from "./pane.js";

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
