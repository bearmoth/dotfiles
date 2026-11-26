// node --test mods/changes-view  (pure helpers only)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { signal, decode, sameRepo, covers } from "./signals.js";

test("signal: a string (shared values are compared by value), carrying the repo and a fresh n", () => {
  const a = signal({ root: "/r", on: null, paths: ["a.js"] }), b = signal({ root: "/r", on: null, paths: ["a.js"] });
  assert.equal(typeof a, "string");
  assert.notEqual(a, b); // two writes in a row are two signals
  assert.deepEqual({ ...decode(a), n: 0 }, { root: "/r", on: null, paths: ["a.js"], n: 0 });
});

test("decode: the old number form, junk and nothing are all ignored", () => {
  for (const raw of [1732700000000, "not json", "", null, undefined, "42", "null"]) assert.equal(decode(raw), null, String(raw));
  assert.equal(decode(JSON.stringify({ n: 1 })), null); // no repo: can't be ours
});

test("sameRepo: root and machine must both match (a missing machine is local)", () => {
  const s = decode(signal({ root: "/r", on: null }));
  assert.equal(sameRepo(s, "/r", null), true);
  assert.equal(sameRepo(s, "/r", undefined), true);
  assert.equal(sameRepo(s, "/other", null), false);
  assert.equal(sameRepo(s, "/r", "box"), false);
  assert.equal(sameRepo(decode(signal({ root: "/r", on: "box" })), "/r", "box"), true);
  assert.equal(sameRepo(null, "/r", null), false);
});

test("covers: a write's paths reach a file by itself, a folder above it, or '.'", () => {
  assert.equal(covers(["src/a.js"], "src/a.js"), true);
  assert.equal(covers(["src"], "src/a.js"), true);
  assert.equal(covers(["."], "x"), true);
  assert.equal(covers(["sr"], "src/a.js"), false);
  assert.equal(covers(undefined, "a"), false);
});

test("viewer's copy is identical", () => {
  const url = (p) => new URL(p, import.meta.url);
  assert.equal(readFileSync(url("./signals.js"), "utf8"), readFileSync(url("../viewer/signals.js"), "utf8"));
});
