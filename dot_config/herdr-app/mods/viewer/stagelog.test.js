// Kept identical in mods/changes-view and mods/viewer, like stagelog.js itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { append, bytes, fit, makeTracer, KEEP_MS, MAX_BYTES, MAX_ENTRY } from "./stagelog.js";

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

// A fake file system with readTextFile's 1 MiB limit and writeTextFile's compare-and-swap.
function disk({ limit = 1 << 20, truncate = false } = {}) {
  const fs = { text: null, writes: 0, removed: 0 };
  fs.io = {
    now: () => 1e9,
    exec: async (cmd, args) => { if (cmd === "rm") { fs.text = null; fs.removed++; } return { code: 0, stdout: "", stderr: "" }; },
    readTextFile: async () => fs.text === null ? null : bytes(fs.text) > limit ? (truncate ? fs.text.slice(0, limit) : null) : fs.text,
    writeTextFile: async (_p, text, expected) => { if (expected !== fs.text) throw new Error("stale"); fs.text = text; fs.writes++; },
  };
  return fs;
}

for (const truncate of [false, true]) test(`tracer: a log already past 1 MiB (read gives ${truncate ? "a cut copy" : "null"}) starts fresh instead of stalling`, async () => {
  const fs = disk({ truncate });
  fs.text = Array.from({ length: 600 }, (_, i) => JSON.stringify(big(i, 1e9))).join("\n") + "\n";
  assert.ok(bytes(fs.text) > 1 << 20);
  const t = makeTracer(fs.io, "/tmp/x.log");
  t({ who: "viewer", action: "stage", paths: ["a.js"] }, "/r");
  await tick();
  assert.equal(fs.removed, 1);
  const lines = fs.text.trim().split("\n");
  assert.ok(bytes(fs.text) <= MAX_BYTES);
  assert.equal(JSON.parse(lines.at(-1)).who, "viewer");
});

test("tracer: a write that loses a race with another pane re-reads and keeps both entries", async () => {
  const fs = disk(), other = JSON.stringify({ t: 1e9, who: "other pane" }) + "\n";
  let raced = false;
  const write = fs.io.writeTextFile;
  fs.io.writeTextFile = async (p, text, expected) => { if (!raced) { raced = true; fs.text = other; } return write(p, text, expected); };
  const t = makeTracer(fs.io, "/tmp/x.log");
  t({ who: "viewer" }, "/r");
  await tick();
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

test("tracer: a failing write never throws", async () => {
  const t = makeTracer({ now: () => 1, exec: async () => { throw new Error("x"); }, readTextFile: async () => null, writeTextFile: async () => { throw new Error("y"); } }, "/tmp/x.log");
  t({}, "/r"); t.prune(); await tick();
});

test("viewer's copies are identical", () => {
  const url = (p) => new URL(p, import.meta.url);
  for (const f of ["stagelog.js", "stagelog.test.js"]) assert.equal(readFileSync(url(`../changes-view/${f}`), "utf8"), readFileSync(url(`../viewer/${f}`), "utf8"), f);
});
