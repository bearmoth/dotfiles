// node --test mods/changes-view  (pure helpers only)
import { test } from "node:test";
import assert from "node:assert/strict";
import { ticked, ledger, issue, settle, bump, land, shown, writing, STALE_MS } from "./optimistic.js";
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

test("ledger: issuing a write leaves the counter alone (the tick lies over any answer; only a finish makes one stale)", () => {
  const l = ledger();
  assert.equal(issue(l, op("s1")).gen, l.gen);
  assert.equal(land(issue(l, op("s1")), l.gen, 0).apply, true);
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

// hear(): the sidebar's side of the viewer's signals (git.stage, then git.changed).
import { hear } from "./optimistic.js";
import { signal, history } from "./signals.js";

const sig = (body) => history(signal(null, { root: "/r", on: null, ...body }))[0];

test("hear: the viewer's 'about to stage' ticks its file here at once", () => {
  const out = hear(ledger(), sig({ paths: ["a.js"], stage: true, op: "v1" }), null, "/r", null, 5);
  assert.equal(out.refresh, false);
  assert.equal(box(git(" M"), out.ledger), "staged");
  assert.equal(out.ledger.ops[0].from, "viewer");
});

test("hear: another repo's (or machine's) signals change nothing", () => {
  const l = ledger();
  assert.equal(hear(l, sig({ paths: ["a.js"], stage: true, op: "v1" }), sig({ op: "v1" }), "/other", null, 0), null);
  assert.equal(hear(l, sig({ paths: ["a.js"], stage: true, op: "v1" }), null, "/r", "box", 0), null);
  assert.equal(hear(l, null, null, "/r", null, 0), null);
});

test("hear: 'done' keeps a good tick until a refresh confirms it, and asks for that refresh", () => {
  let l = hear(ledger(), sig({ paths: ["a.js"], stage: true, op: "v1" }), null, "/r", null, 0).ledger;
  const out = hear(l, null, sig({ paths: ["a.js"], op: "v1", ok: true }), "/r", null, 0);
  assert.equal(out.refresh, true);
  assert.equal(box(git(" M"), out.ledger), "staged");
  assert.equal(out.note, null); // it worked: clears an earlier failure note
});

test("hear: a failed viewer write drops its tick and says why, naming the file", () => {
  let l = hear(ledger(), sig({ paths: ["a.js"], stage: true, op: "v1" }), null, "/r", null, 0).ledger;
  const out = hear(l, null, sig({ paths: ["a.js"], op: "v1", ok: false, error: "Stage failed: git is busy · try again" }), "/r", null, 0);
  assert.equal(box(git(" M"), out.ledger), "unstaged");
  assert.equal(out.note, "a.js: Stage failed: git is busy · try again");
});

test("hear: a write that sent no start (a side taken, a hunk discarded) still makes a refresh in flight stale; a good one clears the note", () => {
  const l = ledger(), out = hear(l, null, sig({ paths: ["a.js"] }), "/r", null, 0);
  assert.equal(out.ledger.gen, l.gen + 1);
  assert.equal(out.note, null);
});

test("hear: a viewer hunk about to be applied (tick: false) ticks nothing, but counts as a write running", () => {
  const out = hear(ledger(), sig({ paths: ["a.js"], stage: true, op: "v1", tick: false }), null, "/r", null, 5);
  assert.equal(box(git(" M"), out.ledger), "unstaged", "a hunk doesn't stage the whole file");
  assert.equal(writing(out.ledger), true);
  assert.deepEqual(out.ledger.ops[0].paths, ["a.js"], "the op still names its file (the stage log follows it)");
  assert.equal(out.refresh, false);
});

test("hear: the hunk's 'done' ends the write and makes a refresh in flight stale; a failed one says why", () => {
  const l = hear(ledger(), sig({ paths: ["a.js"], stage: true, op: "v1", tick: false }), null, "/r", null, 0).ledger;
  const ok = hear(l, null, sig({ paths: ["a.js"], op: "v1", ok: true }), "/r", null, 0);
  assert.equal(writing(ok.ledger), false); assert.equal(ok.ledger.gen, l.gen + 1); assert.equal(ok.refresh, true);
  const bad = hear(l, null, sig({ paths: ["a.js"], op: "v1", ok: false, error: "Stage failed: patch does not apply" }), "/r", null, 0);
  assert.equal(writing(bad.ledger), false); assert.equal(bad.note, "a.js: Stage failed: patch does not apply");
});

test("land: a hunk that never reported back (the viewer closed mid-write) stops counting after 10 s, like a file stage", () => {
  const l = hear(ledger(), sig({ paths: ["a.js"], stage: true, op: "v1", tick: false }), null, "/r", null, 0).ledger;
  assert.equal(writing(land(l, l.gen, STALE_MS - 1).ledger), true);
  assert.equal(writing(land(l, l.gen, STALE_MS + 1).ledger), false);
});

test("hear: both at once (the write was quick) ticks, then settles", () => {
  const out = hear(ledger(), sig({ paths: ["a.js"], stage: true, op: "v1" }), sig({ paths: ["a.js"], op: "v1", ok: true }), "/r", null, 0);
  assert.equal(out.ledger.ops[0].done, out.ledger.gen);
  assert.equal(out.refresh, true);
});

// Phil's repro (live 822eef4, big repo): one viewer git add (code 0, 151 ms), no sidebar write, and
// the sidebar went tick, untick, tick. The untick was a refresh holding git's answer from before the
// write. Through hear(), the path git.stage / git.changed really take:
test("viewer path: a refresh that started before the viewer's write can't untick it, and is thrown away once the write ends", () => {
  let l = ledger();
  const r0 = l.gen; // R0 starts (the timer, the watch, anything) and reads the index: a.js not staged
  l = hear(l, sig({ paths: ["a.js"], stage: true, op: "v1" }), null, "/r", null, 0).ledger; // git.stage: tick
  assert.equal(box(git(" M"), l), "staged");
  // R0 lands now, mid-write, holding " M": git's answer is kept, but the tick lies over it, so the
  // box stays ticked (and no refresh is wasted on a click).
  let out = land(l, r0, 0);
  assert.equal(out.apply, true);
  assert.equal(out.ledger.ops.length, 1); // not confirmed: it started before the write ended
  assert.equal(box(git(" M"), out.ledger), "staged");
  // The write ends (git.changed); R0 had it been slower lands only now: still thrown away.
  l = hear(out.ledger, null, sig({ paths: ["a.js"], op: "v1", ok: true }), "/r", null, 0).ledger;
  out = land(l, r0, 0);
  assert.equal(out.apply, false);
  assert.equal(box(git(" M"), out.ledger), "staged");
  // The rerun starts after the write and reads "M ": applied, the tick is confirmed and dropped.
  out = land(l, l.gen, 0);
  assert.equal(out.apply, true);
  assert.deepEqual(out.ledger.ops, []);
  assert.equal(box(git("M "), out.ledger), "staged");
});

test("viewer path: a refresh that started after the tick but read before the write still can't untick", () => {
  let l = hear(ledger(), sig({ paths: ["a.js"], stage: true, op: "v1" }), null, "/r", null, 0).ledger;
  const r0 = l.gen; // index.lock wakes the watch: R0 starts mid-write, reads " M"
  const early = land(l, r0, 0); // lands before git.changed: applied, but the tick is laid on top
  assert.equal(early.apply, true);
  assert.equal(box(git(" M"), early.ledger), "staged");
  l = hear(early.ledger, null, sig({ paths: ["a.js"], op: "v1", ok: true }), "/r", null, 0).ledger;
  assert.equal(land(l, r0, 0).apply, false); // or lands after git.changed: thrown away
  assert.equal(box(git(" M"), l), "staged");
});

// hearAll(): everything heard since the last render, in one go (review B F2).
import { hearAll } from "./optimistic.js";

test("hearAll: a failed viewer write and another write in the same frame: the tick still goes, the note shows", () => {
  let l = hear(ledger(), sig({ paths: ["a.js"], stage: true, op: "v1" }), null, "/r", null, 0).ledger;
  const out = hearAll(l, [], [sig({ paths: ["a.js"], op: "v1", ok: false, error: "Stage failed: x" }), sig({ paths: ["b.js"] })], "/r", null, 0);
  assert.equal(box(git(" M"), out.ledger), "unstaged");
  assert.equal(out.note, "a.js: Stage failed: x");
  assert.equal(out.refresh, true);
});

test("hearAll: starts are heard before ends, so a quick write's done never comes before its tick", () => {
  const out = hearAll(ledger(), [sig({ paths: ["a.js"], stage: true, op: "v1" })], [sig({ paths: ["a.js"], op: "v1", ok: true })], "/r", null, 0);
  assert.equal(out.ledger.ops[0].done, out.ledger.gen);
});

test("hearAll: nothing about this repo is null", () => {
  assert.equal(hearAll(ledger(), [sig({ root: "/x", paths: ["a"], stage: true })], [], "/r", null, 0), null);
  assert.equal(hearAll(ledger(), [], [], "/r", null, 0), null);
});

test("writing: true while any write (the sidebar's or the viewer's) hasn't finished, false once all have", () => {
  let l = ledger();
  assert.equal(writing(l), false);
  l = issue(l, { id: "s1", paths: ["a.js"], stage: true, t: 0 });
  l = issue(l, { id: "v1", from: "viewer", paths: ["b.js"], stage: true, t: 0 });
  assert.equal(writing(l), true);
  l = settle(l, "s1", true);
  assert.equal(writing(l), true); // the viewer's is still running
  l = settle(l, "v1", false); // a failed one is dropped
  assert.equal(writing(l), false);
});

test("ticked: a path covers itself and what's under it as a folder, never a name that only starts alike", () => {
  const files = [f("a", " M"), f("ab/x.js", " M"), f("a.js", " M"), f("src/a/b/c.js", " M"), f("src/ab.js", " M")];
  const staged = (paths) => ticked(files, paths, true).filter((x) => x.stage === "staged").map((x) => x.path);
  assert.deepEqual(staged(["a"]), ["a"]);
  assert.deepEqual(staged(["src/a"]), ["src/a/b/c.js"]);
  assert.deepEqual(staged(["src"]), ["src/a/b/c.js", "src/ab.js"]);
  assert.deepEqual(staged(["."]).length, 5);
  assert.deepEqual(staged([]), []);
});

test("ticked: a write naming 20,000 files one by one (a conflict among them) is still quick", () => {
  const files = Array.from({ length: 20000 }, (_, i) => f(`dir${i % 50}/f${i}.js`, " M")), paths = files.map((x) => x.path);
  const t = Date.now(), out = ticked(files, paths, true);
  assert.equal(out.every((x) => x.stage === "staged"), true);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms: once per file, not once per file per path`);
});
