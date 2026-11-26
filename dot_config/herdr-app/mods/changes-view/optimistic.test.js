// node --test mods/changes-view  (pure helpers only)
import { test } from "node:test";
import assert from "node:assert/strict";
import { ticked, ledger, issue, settle, bump, land, shown, STALE_MS } from "./optimistic.js";
import { stageState } from "./staging.js";

const f = (path, xy) => ({ path, xy, fresh: xy === "??", stage: stageState(xy) });

test("ticked: staging a file marks it staged at once, others untouched", () => {
  const out = ticked([f("a.js", " M"), f("b.js", " M")], ["a.js"], true);
  assert.equal(out[0].stage, "staged");
  assert.equal(out[0].xy, "M ");
  assert.equal(out[1].stage, "unstaged");
});

test("ticked: a new untracked file stages as added, and unstaging returns it to untracked", () => {
  const staged = ticked([f("n.txt", "??")], ["n.txt"], true);
  assert.equal(staged[0].xy, "A ");
  assert.equal(ticked(staged, ["n.txt"], false)[0].xy, "??");
});

test("ticked: unstaging a modified file leaves it modified in the work tree", () => {
  const out = ticked([f("a.js", "M ")], ["a.js"], false);
  assert.equal(out[0].xy, " M");
  assert.equal(out[0].stage, "unstaged");
});

test("ticked: a folder path covers everything under it; '.' covers everything", () => {
  const files = [f("src/a.js", " M"), f("src/b.js", " M"), f("lib/c.js", " M")];
  assert.deepEqual(ticked(files, ["src"], true).map(x => x.stage), ["staged", "staged", "unstaged"]);
  assert.deepEqual(ticked(files, ["."], true).map(x => x.stage), ["staged", "staged", "staged"]);
});

test("ticked: conflicted files are never touched; the input isn't mutated", () => {
  const files = [f("c.js", "UU"), f("a.js", " M")];
  const out = ticked(files, ["."], true);
  assert.equal(out[0].stage, "conflict");
  assert.equal(files[1].stage, "unstaged");
});

test("ticked: deletions keep their D on both sides, as git add -A / restore --staged would", () => {
  const xy = (code, stage) => ticked([f("d.js", code)], ["d.js"], stage)[0]?.xy;
  assert.equal(xy(" D", true), "D ");
  assert.equal(xy("MD", true), "D ");
  assert.equal(xy("D ", false), " D");
  assert.equal(xy("MD", false), " D");
  assert.equal(xy("MM", false), " M");
});

test("ticked: an added file deleted from the work tree leaves the list either way", () => {
  assert.deepEqual(ticked([f("x.js", "AD")], ["x.js"], true), []);
  assert.deepEqual(ticked([f("x.js", "AD")], ["x.js"], false), []);
});

test("ticked: doing the same write twice predicts the same as once (overlays are re-applied)", () => {
  for (const code of [" M", "MM", "??", " D", "M ", "A ", "D "]) for (const stage of [true, false]) {
    const once = ticked([f("a", code)], ["a"], stage);
    assert.deepEqual(ticked(once, ["a"], stage), once, `${code} ${stage}`);
  }
});

// The ledger: what's shown is git's last answer with the writes it hasn't confirmed yet laid on top.
const git = (code) => [f("a.js", code)];
const op = (id, stage = true, extra = {}) => ({ id, paths: ["a.js"], stage, t: 0, ...extra });
const box = (files, l) => shown(files, l)[0].stage;

test("ledger: a refresh that started mid-write and landed after it can't untick the box", () => {
  // The viewer ticks; git's index.lock wakes the watch, so refresh R0 starts while the write runs.
  let l = issue(ledger(), op("v1", true, { from: "viewer" }));
  const r0 = l.gen;
  l = settle(l, "v1", true); // the write finishes; R0 is still reading the old index
  const out = land(l, r0, 0);
  assert.equal(out.apply, false); // R0's answer is thrown away and the refresh runs again
  assert.equal(box(git(" M"), out.ledger), "staged"); // meanwhile the box stays ticked
  const r1 = land(out.ledger, out.ledger.gen, 0); // the rerun started after the write: git's answer stands
  assert.equal(r1.apply, true);
  assert.deepEqual(r1.ledger.ops, []);
  assert.equal(box(git("M "), r1.ledger), "staged");
});

test("ledger: a refresh that starts and lands during one long write keeps the tick", () => {
  let l = issue(ledger(), op("s1"));
  const out = land(l, l.gen, 0);
  assert.equal(out.apply, true);
  assert.equal(out.ledger.ops.length, 1); // still writing: not confirmed yet
  assert.equal(box(git(" M"), out.ledger), "staged");
});

test("ledger: a failed write is dropped at once, so the box shows git's answer again", () => {
  let l = issue(ledger(), op("s1"));
  assert.equal(box(git(" M"), l), "staged");
  l = settle(l, "s1", false);
  assert.deepEqual(l.ops, []);
  assert.equal(box(git(" M"), l), "unstaged");
});

test("ledger: a confirmed write is dropped once a refresh that began after it lands", () => {
  let l = settle(issue(ledger(), op("s1")), "s1", true);
  const out = land(l, l.gen, 0);
  assert.equal(out.apply, true);
  assert.deepEqual(out.ledger.ops, []);
});

test("ledger: a burst of clicks keeps every tick and needs one quiet refresh to settle", () => {
  let l = ledger();
  const started = l.gen;
  for (let i = 0; i < 6; i++) l = issue(l, op(`s${i}`, i % 2 === 0)); // stage, unstage, stage, ...
  assert.equal(box(git(" M"), l), "unstaged"); // the last click (an unstage) wins
  for (let i = 0; i < 6; i++) l = settle(l, `s${i}`, true);
  assert.equal(land(l, started, 0).apply, false);
  const quiet = land(l, l.gen, 0);
  assert.equal(quiet.apply, true);
  assert.deepEqual(quiet.ledger.ops, []);
});

test("ledger: later writes lay over earlier ones in click order", () => {
  const l = issue(issue(ledger(), op("s1", true)), op("s2", false));
  assert.equal(box(git(" M"), l), "unstaged");
});

test("ledger: a viewer write that never reports back stops showing after STALE_MS", () => {
  let l = issue(ledger(), op("v1", true, { from: "viewer", t: 1000 }));
  assert.equal(land(l, l.gen, 1000 + STALE_MS - 1).ledger.ops.length, 1);
  assert.deepEqual(land(l, l.gen, 1000 + STALE_MS + 1).ledger.ops, []);
  // The sidebar's own writes always report back, however long git takes.
  l = issue(ledger(), op("s1", true, { t: 1000 }));
  assert.equal(land(l, l.gen, 1000 + 10 * STALE_MS).ledger.ops.length, 1);
});

test("ledger: someone else's write (a viewer hunk) still throws away a refresh that spans it", () => {
  const l = ledger(), from = l.gen;
  assert.equal(land(bump(l), from, 0).apply, false);
});

test("ledger: settling a write it never saw (another folder's) only bumps the counter", () => {
  const l = issue(ledger(), op("s1"));
  const out = settle(l, "zzz", true);
  assert.equal(out.gen, l.gen + 1);
  assert.deepEqual(out.ops, l.ops);
});
