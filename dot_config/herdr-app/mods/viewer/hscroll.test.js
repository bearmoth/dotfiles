// node --test mods/viewer  (sideways scrolling math for the side-by-side diff)
import { test } from "node:test";
import assert from "node:assert/strict";
import { clampShift, maxShift, sideways, thumb, limits, drawShift } from "./hscroll.js";

test("clampShift keeps the offset within [0, max]", () => {
  assert.equal(clampShift(-5, 100), 0);
  assert.equal(clampShift(40, 100), 40);
  assert.equal(clampShift(140, 100), 100);
  assert.equal(clampShift(40, 0), 0);
});

test("clampShift keeps fractions: small trackpad deltas add up instead of rounding away", () => {
  assert.equal(clampShift(0.3 + 0.3, 100), 0.6);
});

test("maxShift is the largest overshoot of any kind of row, never negative", () => {
  assert.equal(maxShift([{ content: 900, visible: 400 }, { content: 600, visible: 820 }]), 500);
  assert.equal(maxShift([{ content: 300, visible: 400 }, { content: 1000, visible: 820 }]), 180);
  assert.equal(maxShift([{ content: 300, visible: 400 }]), 0);
  assert.equal(maxShift([]), 0);
  assert.equal(maxShift([{ content: 400.2, visible: 400 }]), 1);
});

const wheel = (x, y, shift = false) => ({ delta: { x, y }, modifiers: { shift, control: false, alt: false, platform: false, function: false } });

test("sideways: a sideways swipe moves the text and is kept from the list, so it can't turn into vertical", () => {
  // GPUI deltas run opposite to the offset: a swipe that reveals the right is negative.
  assert.deepEqual(sideways(wheel(-30, 0), 100), { dx: 30, stop: true });
  assert.deepEqual(sideways(wheel(12, 0), 100), { dx: -12, stop: true });
});

test("sideways: a mostly sideways diagonal moves the text and still reaches the list", () => {
  assert.deepEqual(sideways(wheel(-30, 4), 100), { dx: 30, stop: false });
});

test("sideways: a mostly vertical swipe is vertical only, so the text doesn't creep (trackpads report a little x)", () => {
  assert.deepEqual(sideways(wheel(3, -40), 100), { dx: 0, stop: false });
  assert.deepEqual(sideways(wheel(5, 5), 100), { dx: 0, stop: false });
  assert.deepEqual(sideways(wheel(0, -40), 100), { dx: 0, stop: false });
});

test("sideways: Shift+vertical wheel scrolls sideways and keeps the list still", () => {
  assert.deepEqual(sideways(wheel(0, -40, true), 100), { dx: 40, stop: true });
});

test("sideways: Shift with a horizontal delta (macOS turns Shift+wheel into x) takes the x path", () => {
  assert.deepEqual(sideways(wheel(-40, 0, true), 100), { dx: 40, stop: true });
});

test("sideways: with nothing to scroll sideways, nothing is stopped; Shift+wheel stays vertical", () => {
  assert.deepEqual(sideways(wheel(-30, 0), 0), { dx: 0, stop: false });
  assert.deepEqual(sideways(wheel(0, -40, true), 0), { dx: 0, stop: false });
});

test("thumb: none when nothing overflows", () => {
  assert.equal(thumb(0, 0, 400, 800), null);
  assert.equal(thumb(0, 100, 400, 0), null);
});

test("thumb: sized by how much is visible, placed by the offset", () => {
  assert.deepEqual(thumb(0, 400, 400, 800), { left: 0, width: 400 });
  assert.deepEqual(thumb(400, 400, 400, 800), { left: 400, width: 400 });
  assert.deepEqual(thumb(200, 400, 400, 800), { left: 200, width: 400 });
});

test("thumb: never thinner than the minimum, never past the track", () => {
  const t = thumb(100000, 100000, 100, 800);
  assert.equal(t.width, 24);
  assert.equal(t.left, 776);
  assert.deepEqual(thumb(0, 1, 400, 20), { left: 0, width: 20 });
});

test("limits: each kind of row has its own limit; the larger drives input and the thumb", () => {
  // A staged new file with one long line (full width) above short pairs.
  const l = limits({ pair: { content: 563, visible: 540 }, full: { content: 2128, visible: 1141 } });
  assert.deepEqual(l, { pair: 23, full: 987, max: 987, visible: 1141 });
  // The reverse: long pairs, short full-width rows.
  assert.deepEqual(limits({ pair: { content: 1540, visible: 540 }, full: { content: 300, visible: 1141 } }), { pair: 1000, full: 0, max: 1000, visible: 540 });
  assert.deepEqual(limits({ pair: { content: 100, visible: 540 }, full: { content: 100, visible: 1141 } }), { pair: 0, full: 0, max: 0, visible: 540 });
});

test("drawShift: a kind stops at its own end instead of scrolling into blank space, in whole px", () => {
  assert.equal(drawShift(987, 23), 23);
  assert.equal(drawShift(10.4, 23), 10);
  assert.equal(drawShift(500, 0), 0);
});
