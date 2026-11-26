// node --test mods/changes-view  (pure helpers only)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { signal, history, latest, since, KEEP, sameRepo, covers, gitError } from "./signals.js";

test("signal: a string (shared values are compared by value) holding the recent signals, newest last", () => {
  const a = signal(null, { root: "/r", on: null, paths: ["a.js"] }), b = signal(a, { root: "/r", paths: ["b.js"] });
  assert.equal(typeof b, "string");
  assert.notEqual(a, b);
  assert.deepEqual(history(b).map((x) => x.paths[0]), ["a.js", "b.js"]);
  assert.equal(history(b)[1].on, null);
  assert.ok(history(b)[1].n > history(b)[0].n); // n counts up per key, even within one millisecond
});

test("signal: only the last KEEP are kept", () => {
  let raw = null;
  for (let i = 0; i < KEEP + 3; i++) raw = signal(raw, { root: "/r", i });
  assert.equal(history(raw).length, KEEP);
  assert.equal(history(raw).at(-1).i, KEEP + 2);
});

test("history: the old number and single-object forms, junk and nothing are all ignored", () => {
  for (const raw of [1732700000000, "not json", "", null, undefined, "42", "null", JSON.stringify({ root: "/r", n: 1 })]) assert.deepEqual(history(raw), [], String(raw));
  assert.deepEqual(history(JSON.stringify([{ n: 1 }, { root: "/r", n: 2 }])).map((x) => x.n), [2]); // no repo: can't be ours
});

test("since: every signal after the last one seen, so two in one frame are both heard", () => {
  // The viewer's write failed, and the sidebar's own write ended before the sidebar next rendered.
  const seen = latest(signal(null, { root: "/r", src: "S" }));
  let raw = signal(signal(null, { root: "/r", src: "S" }), { root: "/r", src: "V", op: "v1", ok: false, error: "x" });
  raw = signal(raw, { root: "/r", src: "S" });
  const got = since(raw, seen, "S");
  assert.deepEqual(got.items.map((x) => x.op), ["v1"]); // the sidebar's own is skipped, the viewer's isn't lost
  assert.equal(got.seen, latest(raw));
  assert.deepEqual(since(raw, got.seen, "S").items, []); // and each is heard once
});

test("since: two viewers in one frame are both heard; nothing new leaves seen alone", () => {
  const raw = signal(signal(null, { root: "/r", src: "V1", op: "a" }), { root: "/r", src: "V2", op: "b" });
  assert.deepEqual(since(raw, 0, "S").items.map((x) => x.op), ["a", "b"]);
  assert.deepEqual(since(null, 7, "S"), { items: [], seen: 7 });
});

test("sameRepo: root and machine must both match (a missing machine is local)", () => {
  const one = (body) => history(signal(null, body))[0], s = one({ root: "/r", on: null });
  assert.equal(sameRepo(s, "/r", null), true);
  assert.equal(sameRepo(s, "/r", undefined), true);
  assert.equal(sameRepo(s, "/other", null), false);
  assert.equal(sameRepo(s, "/r", "box"), false);
  assert.equal(sameRepo(one({ root: "/r", on: "box" }), "/r", "box"), true);
  assert.equal(sameRepo(null, "/r", null), false);
});

test("covers: a write's paths reach a file by itself, a folder above it, or '.'", () => {
  assert.equal(covers(["src/a.js"], "src/a.js"), true);
  assert.equal(covers(["src"], "src/a.js"), true);
  assert.equal(covers(["."], "x"), true);
  assert.equal(covers(["sr"], "src/a.js"), false);
  assert.equal(covers(undefined, "a"), false);
});

// What git 2.56 prints when lazygit (or an agent) is writing the index at the same moment.
const LOCKED = `fatal: Unable to create '/private/tmp/r/.git/index.lock': File exists.

Another git process seems to be running in this repository, or the lock file may be stale`;

test("gitError: a held index.lock is named (a crashed one stays until removed), under 40 characters", () => {
  assert.equal(gitError(LOCKED), "index.lock held (git busy?) · try again");
  assert.equal(gitError(new Error(LOCKED)), "index.lock held (git busy?) · try again");
});

test("gitError: otherwise git's last error line, without its fatal:/error: prefix", () => {
  assert.equal(gitError("error: patch failed: a.js:3\nerror: a.js: patch does not apply"), "a.js: patch does not apply");
  assert.equal(gitError("Error: fatal: pathspec 'x' did not match any files\nhint: try again"), "pathspec 'x' did not match any files");
  assert.equal(gitError("Error: still has conflict markers"), "still has conflict markers");
  assert.equal(gitError(""), "unknown error");
});

test("viewer's copy is identical", () => {
  const url = (p) => new URL(p, import.meta.url);
  assert.equal(readFileSync(url("./signals.js"), "utf8"), readFileSync(url("../viewer/signals.js"), "utf8"));
});
