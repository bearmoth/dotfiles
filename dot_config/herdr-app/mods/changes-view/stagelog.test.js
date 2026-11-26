// Kept identical in mods/changes-view and mods/viewer, like stagelog.js itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { append, bytes, fit, makeTracer, scope, parseStatus, parseCached, screenOf, mismatch, KEEP_MS, MAX_BYTES, MAX_ENTRY, FOLLOW_MS } from "./stagelog.js";

const tick = () => new Promise((r) => setTimeout(r, 20));
const big = (i, t) => ({ t, i, paths: Array.from({ length: 40 }, (_, k) => `services/payments/src/handlers/very/deep/folder/file-${i}-${k}.ts`) });

test("bytes: UTF-8 length, not UTF-16 units", () => {
  assert.equal(bytes("abc"), 3);
  assert.equal(bytes("é"), 2);
  assert.equal(bytes("€"), 3);
  assert.equal(bytes("😀"), 4); // a surrogate pair is one 4-byte character
  assert.equal(bytes("\ud800"), 3); // a lone surrogate is written as U+FFFD
});

test("append: adds the entry and drops lines older than the window", () => {
  const now = 10 * KEEP_MS, old = JSON.stringify({ t: now - KEEP_MS - 1 }), fresh = JSON.stringify({ t: now - 5 });
  const out = append(`${old}\n${fresh}\n`, { t: now, a: 1 }, now).trim().split("\n");
  assert.equal(out.length, 2);
  assert.equal(JSON.parse(out[0]).t, now - 5);
  assert.equal(JSON.parse(out[1]).a, 1);
});

test("append: discards junk lines (a cut-off last line too)", () => {
  const now = 1e9, ok = JSON.stringify({ t: now, i: 1 });
  const out = append(`garbage\n${ok}\n{"t":${now},"i":2,"pa`, { t: now, i: 3 }, now).trim().split("\n");
  assert.deepEqual(out.map((l) => JSON.parse(l).i), [1, 3]);
});

test("append: keeps the log under MAX_BYTES, dropping the oldest whole entries first", () => {
  const now = 1e9;
  let text = "";
  for (let i = 0; i < 600; i++) text = append(text, big(i, now), now);
  assert.ok(bytes(text) <= MAX_BYTES, `${bytes(text)} bytes`);
  assert.ok(MAX_BYTES <= 512 * 1024); // well under readTextFile's 1 MiB
  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.at(-1).i, 599); // the newest is always kept
  assert.deepEqual(lines.map((l) => l.i), lines.map((_, k) => 600 - lines.length + k)); // a contiguous newest run
});

test("append: with no entry it only prunes; nothing left is an empty text", () => {
  const now = 10 * KEEP_MS;
  assert.equal(append(JSON.stringify({ t: 0 }) + "\n", null, now), "");
  assert.equal(append("", null, now), "");
});

test("fit: a small entry is left whole", () => {
  const e = { t: 1, who: "sidebar", paths: ["a.js"] };
  assert.deepEqual(JSON.parse(fit(e)), e);
});

test("fit: a huge entry is cut to MAX_ENTRY bytes, keeping its scalar fields and saying how much was dropped", () => {
  const paths = Array.from({ length: 5000 }, (_, k) => `deep/folder/ünïcode-${k}.ts`);
  const files = Object.fromEntries(paths.map((p) => [p, "M "]));
  const line = fit({ t: 7, who: "sidebar", action: "stage", op: "s1", paths, screen: { files }, err: "x".repeat(20000) });
  assert.ok(bytes(line) <= MAX_ENTRY, `${bytes(line)} bytes`);
  const e = JSON.parse(line);
  assert.equal(e.t, 7); assert.equal(e.who, "sidebar"); assert.equal(e.action, "stage"); assert.equal(e.op, "s1");
  assert.equal(e.cut, true);
  if (e.paths) assert.match(String(e.paths.at(-1)), /more/);
});


test("scope: a nested file is read with its folder, a top-level file alone, Stage all from the index only", () => {
  assert.deepEqual(scope(["src/a/b.js"]), { full: ["src/a/b.js"], near: ["src/a"], wide: false });
  assert.deepEqual(scope(["top.js"]), { full: ["top.js"], near: [], wide: false });
  assert.deepEqual(scope(["src/a"]), { full: ["src/a"], near: ["src"], wide: false });
  assert.deepEqual(scope(["src/a", "src/a/b.js"]), { full: ["src/a", "src/a/b.js"], near: ["src"], wide: false });
  assert.equal(scope(["."]).wide, true);
  assert.equal(scope(Array.from({ length: 41 }, (_, i) => `f${i}`)).wide, true);
});

test("parseStatus and parseCached: git's -z output as path -> code ('*': only the staged side was read)", () => {
  assert.deepEqual(parseStatus("AM a/b/x.js\0A  a/b/y z.js\0?? a/b/new.js\0"), { "a/b/x.js": "AM", "a/b/y z.js": "A ", "a/b/new.js": "??" });
  assert.deepEqual(parseCached("A\0a/b/x.js\0M\0a/b/y z.js\0"), { "a/b/x.js": "A*", "a/b/y z.js": "M*" });
  assert.deepEqual(parseStatus(""), {});
  assert.deepEqual(parseCached(""), {});
});

test("screenOf: the boxes shown for the clicked paths and the other files in their folder, and the folder rows", () => {
  const files = [{ path: "src/a/b.js", xy: "M " }, { path: "src/a/c.js", xy: "M " }, { path: "src/z.js", xy: " M" }, { path: "top.js", xy: "??" }];
  const dirs = new Map([["src", "partial"], ["src/a", "staged"]]);
  assert.deepEqual(screenOf(files, ["src/a/b.js"], { dirs }), { files: { "src/a/b.js": "M ", "src/a/c.js": "M " }, dirs: { src: "partial", "src/a": "staged" } });
  assert.deepEqual(screenOf(files, ["src/a"], { dirs }).files, { "src/a/b.js": "M ", "src/a/c.js": "M ", "src/z.js": " M" });
  assert.equal(Object.keys(screenOf(files, ["."]).files).length, 4);
  assert.equal(screenOf(files, ["top.js"], { limited: true }).limited, true); // over 1,000 files: one missing isn't a mismatch
});

const rec = (o) => ({ action: "unstage", stage: false, paths: ["src/a/b.js"], ok: true, sc: scope(o.paths ?? ["src/a/b.js"]), display: [], ...o });
const agree = { screen: { files: { "src/a/b.js": "M ", "src/a/c.js": "M " } }, before: { files: { "src/a/b.js": "M ", "src/a/c.js": "M*" } }, after: { files: { "src/a/b.js": " M", "src/a/c.js": "M*" } } };

test("mismatch: null when the screen, git and the click agree", () => {
  assert.equal(mismatch(rec({ ...agree, display: [[0, { "src/a/b.js": "unstaged" }]], confirmed: true })), null);
});

test("mismatch: compares box states, not git's codes (MM and AM are both part-staged)", () => {
  assert.equal(mismatch(rec({ ...agree, screen: { files: { "src/a/b.js": "MM", "src/a/c.js": "M " } }, before: { files: { "src/a/b.js": "AM", "src/a/c.js": "M*" } } })), null);
});

test("mismatch: stale, the screen showing something git didn't have at the click", () => {
  const m = mismatch(rec({ ...agree, screen: { files: { "src/a/b.js": "M ", "src/a/c.js": " M" } } }));
  assert.deepEqual(m, { stale: ["src/a/c.js: screen unstaged, git staged*"] });
});

test("mismatch: strays, files the write didn't name whose git state changed (the 'different set of files')", () => {
  const m = mismatch(rec({ ...agree, after: { files: { "src/a/b.js": " M" } } }));
  assert.deepEqual(m, { strays: ["src/a/c.js: staged* > unstaged*"] });
});

test("mismatch: missed, a clicked file that didn't end up the way the click meant", () => {
  const same = { ...agree, after: { files: { "src/a/b.js": "M ", "src/a/c.js": "M*" } } };
  assert.deepEqual(mismatch(rec(same)), { missed: ["src/a/b.js: git staged, wanted unstaged"] });
  assert.equal(mismatch(rec({ ...same, ok: false })), null); // a failed write isn't expected to change anything
  assert.equal(mismatch(rec({ ...same, action: "hunk-unstage" })), null); // a hunk isn't the whole file
});

test("mismatch: flicker, a box that changed more than once (ticked, unticked, ticked)", () => {
  const base = { action: "stage", stage: true, paths: ["a.js"], ok: true, sc: scope(["a.js"]), screen: { files: { "a.js": " M" } } };
  const display = [[0, { "a.js": "staged" }], [700, { "a.js": "unstaged" }], [1300, { "a.js": "staged" }]];
  assert.deepEqual(mismatch({ ...base, display }), { flicker: ["a.js: unstaged > staged > unstaged > staged"] });
  assert.equal(mismatch({ ...base, ok: false, display: display.slice(0, 2) }), null); // a failed write's tick going back is expected
});

test("mismatch: end, the box still disagreeing with git once the confirming reload has landed", () => {
  const m = mismatch({ action: "stage", stage: true, paths: ["a.js"], ok: true, sc: scope(["a.js"]), screen: { files: { "a.js": "unstaged" }, only: true },
    before: { files: { "a.js": " M" } }, after: { files: { "a.js": "M " } }, display: [], confirmed: true });
  assert.deepEqual(m, { end: ["a.js: shows unstaged, git staged"] });
});

test("mismatch: Stage all compares the index side only, and a file git doesn't list there isn't a miss", () => {
  const sc = scope(["."]);
  assert.equal(mismatch({ action: "stage", stage: true, paths: ["."], ok: true, sc, screen: { files: { "a.js": " M", "b.js": "??" } }, before: { files: {} }, after: { files: { "a.js": "M*" } } }), null);
  assert.deepEqual(mismatch({ action: "unstage", stage: false, paths: ["."], ok: true, sc, screen: { files: { "a.js": "M " } }, before: { files: { "a.js": "M*" } }, after: { files: { "a.js": "M*" } } }),
    { missed: ["a.js: git staged*, wanted unstaged"] });
});

// A fake file system with readTextFile's 1 MiB limit and writeTextFile's compare-and-swap.
function disk({ limit = 1 << 20, truncate = false } = {}) {
  const fs = { text: null, writes: 0, removed: 0 };
  fs.io = {
    now: () => 1e9,
    exec: async (cmd) => { if (cmd === "rm") { fs.text = null; fs.removed++; } return { code: 0, stdout: "", stderr: "" }; },
    readTextFile: async () => fs.text === null ? null : bytes(fs.text) > limit ? (truncate ? fs.text.slice(0, limit) : null) : fs.text,
    writeTextFile: async (_p, text, expected) => { if (expected !== fs.text) throw new Error("stale"); fs.text = text; fs.writes++; },
  };
  return fs;
}

// A fake git over path -> code, answering the tracer's two reads; `calls` keeps their arguments.
function fakeGit(files) {
  const g = { files: { ...files }, calls: [] };
  const under = (ps, p) => ps.some((q) => p === q || p.startsWith(q + "/"));
  g.exec = async (_cmd, args) => {
    g.calls.push(args);
    const i = args.indexOf("--"), ps = i < 0 ? null : args.slice(i + 1).map((a) => a.replace(":(literal)", ""));
    const hit = Object.entries(g.files).filter(([p]) => !ps || under(ps, p));
    if (args.includes("status")) return { code: 0, stdout: hit.map(([p, xy]) => `${xy} ${p}\0`).join(""), stderr: "" };
    if (args.includes("--cached")) return { code: 0, stdout: hit.filter(([, xy]) => xy[0] !== " " && xy[0] !== "?").map(([p, xy]) => `${xy[0]}\0${p}\0`).join(""), stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  return g;
}

// Disk and git together, with a clock the test moves.
function rig(files) {
  const fs = disk(), g = fakeGit(files), clock = { t: 1e9 };
  const io = { ...fs.io, now: () => clock.t, exec: (cmd, args, opts) => cmd === "rm" ? fs.io.exec(cmd, args) : g.exec(cmd, args, opts) };
  return { fs, g, clock, t: makeTracer(io, "/tmp/x.log"), lines: () => (fs.text ?? "").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
}

async function logOne(t, who) {
  const r = t.begin({ who, action: "stage", op: "x", paths: ["a.js"], stage: true }, { cwd: "/r", screen: { files: {} } });
  await r.before(); await r.end({ code: 0, err: null });
}

test("tracer: a sidebar unstage logs the screen, git before and after, the timing and the boxes until git confirms", async () => {
  const r = rig({ "src/a/b.js": "M ", "src/a/c.js": "M ", "other/z.js": "M " });
  const shown = [{ path: "src/a/b.js", xy: "M " }, { path: "src/a/c.js", xy: "M " }, { path: "other/z.js", xy: "M " }];
  const w = r.t.begin({ who: "sidebar", action: "unstage", op: "s1", paths: ["src/a/b.js"], stage: false }, { cwd: "/r", on: null, screen: screenOf(shown, ["src/a/b.js"], { dirs: new Map([["src/a", "staged"]]) }) });
  r.t.saw([{ path: "src/a/b.js", xy: " M" }, ...shown.slice(1)], { pending: ["s1"] }); // the tick, as the write is issued
  r.clock.t += 5; await w.before();
  // Every read is git's read-only kind, scoped to the file and its folder, and done before the write.
  assert.equal(r.g.calls.length, 2);
  for (const a of r.g.calls) assert.deepEqual(a.slice(0, 5), ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"]);
  assert.ok(r.g.calls.some((a) => a.includes("status") && a.at(-1) === ":(literal)src/a/b.js"));
  assert.ok(r.g.calls.some((a) => a.includes("--cached") && a.at(-1) === ":(literal)src/a"));
  r.g.files["src/a/b.js"] = " M"; r.clock.t += 100; // the write
  await w.end({ code: 0, err: null });
  r.clock.t += 900; r.t.saw([{ path: "src/a/b.js", xy: " M" }, ...shown.slice(1)], { pending: [] }); // the confirming refresh
  await tick();
  const [main, follow] = r.lines();
  assert.equal(main.op, "s1"); assert.equal(main.who, "sidebar"); assert.equal(main.t, 1e9);
  assert.match(main.time, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/); // local time, for matching to a click
  assert.equal(new Date(main.time.replace(" ", "T")).getTime(), 1e9);
  assert.deepEqual(main.screen, { files: { "src/a/b.js": "M ", "src/a/c.js": "M " }, dirs: { "src/a": "staged" } });
  assert.deepEqual(main.git.before, { "src/a/b.js": "M ", "src/a/c.js": "M*" });
  assert.deepEqual(main.git.after, { "src/a/b.js": " M", "src/a/c.js": "M*" });
  assert.deepEqual(main.ms, { queue: 5, read: 0, write: 100, after: 0 });
  assert.equal(main.mismatch, null);
  assert.equal(follow.kind, "shown"); assert.equal(follow.op, "s1");
  assert.equal(follow.ms.confirm, 1005);
  assert.deepEqual(follow.display, [[0, { "src/a/b.js": "unstaged" }]]);
  assert.equal(follow.mismatch, null);
});

test("tracer: the sidebar hearing a viewer stage logs its box flipping (tick, untick, tick) until git confirms", async () => {
  const r = rig({});
  r.t.heard({ who: "sidebar", action: "heard-stage", op: "v1-5", paths: ["a.js"], stage: true }, { screen: { files: { "a.js": " M" } } });
  r.t.saw([{ path: "a.js", xy: "M " }], { pending: ["v1-5"] });
  r.clock.t += 700; r.t.saw([{ path: "a.js", xy: " M" }], { pending: ["v1-5"] }); // a refresh that read git before the write
  r.clock.t += 600; r.t.saw([{ path: "a.js", xy: "M " }], { pending: ["v1-5"] });
  r.clock.t += 400; r.t.saw([{ path: "a.js", xy: "M " }], { pending: [] });
  await tick();
  const [follow] = r.lines();
  assert.equal(follow.kind, "shown"); assert.equal(follow.action, "heard-stage");
  assert.deepEqual(follow.display.map((d) => d[0]), [0, 700, 1300]);
  assert.deepEqual(follow.mismatch, { flicker: ["a.js: unstaged > staged > unstaged > staged"] });
  assert.equal(follow.ms.confirm, 1700);
  assert.equal(r.g.calls.length, 0); // no git reads of its own: the viewer's log has them
});

test("tracer: a viewer stage is confirmed by the first load of that file started after the write ended", async () => {
  const r = rig({ "a/b.js": " M" });
  const w = r.t.begin({ who: "viewer", action: "stage", op: "v1-1", paths: ["a/b.js"], stage: true }, { cwd: "/r", screen: { files: { "a/b.js": "unstaged" }, only: true } });
  await w.before();
  r.clock.t += 50; r.t.saw([{ path: "a/b.js", stage: "unstaged" }], { only: true, startedAt: r.clock.t - 40 }); // a load from mid-write
  r.g.files["a/b.js"] = "M "; r.clock.t += 50; await w.end({ code: 0, err: null });
  r.clock.t += 10; r.t.saw([{ path: "other.js", stage: "staged" }], { only: true, startedAt: r.clock.t }); // another file: says nothing about this one
  r.clock.t += 200; r.t.saw([{ path: "a/b.js", stage: "staged" }], { only: true, startedAt: r.clock.t - 150 });
  await tick();
  const [main, follow] = r.lines();
  assert.equal(main.mismatch, null);
  assert.deepEqual(follow.display, [[310, { "a/b.js": "staged" }]]);
  assert.equal(follow.ms.confirm, 310);
  assert.equal(follow.mismatch, null);
});

test("tracer: a write never confirmed is still followed up once FOLLOW_MS has passed", async () => {
  const r = rig({ "a.js": " M" });
  const w = r.t.begin({ who: "viewer", action: "stage", op: "v1", paths: ["a.js"], stage: true }, { cwd: "/r", screen: { files: { "a.js": "unstaged" }, only: true } });
  await w.before(); await w.end({ code: 0, err: null });
  r.clock.t += FOLLOW_MS + 1; r.t.saw([], { only: true, startedAt: r.clock.t });
  await tick();
  const follow = r.lines().find((l) => l.kind === "shown");
  assert.equal(follow.ms.confirm, null);
});

test("tracer: a git read that fails is logged as an error and never holds up the write", async () => {
  const r = rig({});
  r.g.exec = async () => { throw new Error("no git"); };
  const w = r.t.begin({ who: "viewer", action: "stage", op: "v1", paths: ["a.js"], stage: true }, { cwd: "/r", screen: { files: { "a.js": "unstaged" }, only: true } });
  await w.before(); await w.end({ code: 0, err: null }); await tick();
  const [main] = r.lines();
  assert.match(main.git.before.error, /no git/); assert.match(main.git.after.error, /no git/);
  assert.equal(main.mismatch, null);
});

for (const truncate of [false, true]) test(`tracer: a log already past 1 MiB (read gives ${truncate ? "a cut copy" : "null"}) starts fresh instead of stalling`, async () => {
  const fs = disk({ truncate });
  fs.text = Array.from({ length: 600 }, (_, i) => JSON.stringify(big(i, 1e9))).join("\n") + "\n";
  assert.ok(bytes(fs.text) > 1 << 20);
  const t = makeTracer(fs.io, "/tmp/x.log");
  await logOne(t, "viewer"); await tick();
  assert.equal(fs.removed, 1);
  assert.ok(bytes(fs.text) <= MAX_BYTES);
  assert.equal(JSON.parse(fs.text.trim().split("\n").at(-1)).who, "viewer");
});

test("tracer: a write that loses a race with another pane re-reads and keeps both entries", async () => {
  const fs = disk(), other = JSON.stringify({ t: 1e9, who: "other pane" }) + "\n";
  let raced = false;
  const write = fs.io.writeTextFile;
  fs.io.writeTextFile = async (p, text, expected) => { if (!raced) { raced = true; fs.text = other; } return write(p, text, expected); };
  const t = makeTracer(fs.io, "/tmp/x.log");
  await logOne(t, "viewer"); await tick();
  assert.equal(fs.removed, 0);
  assert.deepEqual(fs.text.trim().split("\n").map((l) => JSON.parse(l).who), ["other pane", "viewer"]);
});

test("tracer: prune drops what's past the window, and removes a log with nothing left", async () => {
  const fs = disk();
  fs.text = JSON.stringify({ t: 1e9 - KEEP_MS - 1 }) + "\n" + JSON.stringify({ t: 1e9, keep: 1 }) + "\n";
  const t = makeTracer(fs.io, "/tmp/x.log");
  t.prune(); await tick();
  assert.deepEqual(fs.text.trim().split("\n").map((l) => JSON.parse(l).keep), [1]);
  fs.text = JSON.stringify({ t: 0 }) + "\n";
  t.prune(); await tick();
  assert.equal(fs.text, null);
  t.prune(); await tick(); // no file: nothing to do, nothing thrown
  assert.equal(fs.text, null);
});

test("tracer: failing reads and writes never throw", async () => {
  const t = makeTracer({ now: () => 1, exec: async () => { throw new Error("x"); }, readTextFile: async () => null, writeTextFile: async () => { throw new Error("y"); } }, "/tmp/x.log");
  await logOne(t, "viewer"); t.prune(); t.saw([], {}); await tick();
});

test("tracer: never throws into a stage action, so a bug here can't block a write or the write queue", async () => {
  const r = rig({});
  const w = r.t.begin(undefined, undefined);
  await w.before(); await w.end();
  r.t.saw(undefined); r.t.heard(null);
  const v = r.t.begin({ who: "viewer", action: "stage", op: "v1", paths: ["a.js"], stage: true }, { cwd: "/r", screen: { files: { "a.js": null }, only: true } });
  await v.before(); await v.end({ code: 0, err: null }); await tick();
  assert.equal(r.lines()[0].op, "v1");
});

test("viewer's copies are identical", () => {
  const url = (p) => new URL(p, import.meta.url);
  for (const f of ["stagelog.js", "stagelog.test.js"]) assert.equal(readFileSync(url(`../changes-view/${f}`), "utf8"), readFileSync(url(`../viewer/${f}`), "utf8"), f);
});
