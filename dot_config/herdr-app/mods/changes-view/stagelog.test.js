import { test } from "node:test";
import assert from "node:assert/strict";
import { append, makeTracer, KEEP_MS, KEEP_LINES } from "./stagelog.js";

test("append: adds the entry and drops lines older than the window", () => {
  const now = 10 * KEEP_MS, old = JSON.stringify({ t: now - KEEP_MS - 1 }), fresh = JSON.stringify({ t: now - 5 });
  const out = append(`${old}\n${fresh}\n`, { t: now, a: 1 }, now).trim().split("\n");
  assert.equal(out.length, 2);
  assert.equal(JSON.parse(out[0]).t, now - 5);
  assert.equal(JSON.parse(out[1]).a, 1);
});

test("append: caps the line count and discards junk lines", () => {
  const now = 1e9, lines = Array.from({ length: KEEP_LINES + 20 }, (_, i) => JSON.stringify({ t: now, i })).join("\n");
  const out = append("garbage\n" + lines, { t: now, i: "new" }, now).trim().split("\n");
  assert.equal(out.length, KEEP_LINES);
  assert.equal(JSON.parse(out.at(-1)).i, "new");
});

test("tracer: records the entry with what git says is staged afterwards", async () => {
  let file = null;
  const t = makeTracer({
    exec: async () => ({ code: 0, stdout: "a.js\nb.js\n" }),
    readTextFile: async () => { if (file === null) throw new Error("none"); return file; },
    writeTextFile: async (_p, text, expected) => { assert.equal(expected, file); file = text; },
  }, "/tmp/x.log");
  t({ who: "viewer", action: "stage", paths: ["a.js"] }, "/r", undefined);
  await new Promise((r) => setTimeout(r, 20));
  const e = JSON.parse(file.trim());
  assert.deepEqual(e.stagedAfter, { count: 2, files: ["a.js", "b.js"] });
  assert.equal(e.who, "viewer");
});

test("tracer: a failing write never throws", async () => {
  const t = makeTracer({ exec: async () => { throw new Error("x"); }, readTextFile: async () => null, writeTextFile: async () => { throw new Error("y"); } }, "/tmp/x.log");
  t({}, "/r"); await new Promise((r) => setTimeout(r, 20));
});
