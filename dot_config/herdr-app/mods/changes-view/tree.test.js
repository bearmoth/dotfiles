// node --test mods/changes-view  (pure helpers only)
import { test } from "node:test";
import assert from "node:assert/strict";
import { tree, SHOWN, sharedRow } from "./tree.js";

const f = (path, stage = "unstaged") => ({ path, stage });
const names = (n) => n.files.map((x) => x.name);

test("tree: files nest under their folders; each folder's box combines everything under it", () => {
  const t = tree([f("a/b/x.js", "staged"), f("a/y.js"), f("z.js", "staged")]);
  assert.deepEqual(names(t), ["z.js"]);
  assert.deepEqual(names(t.dirs.get("a")), ["y.js"]);
  assert.deepEqual(names(t.dirs.get("a").dirs.get("b")), ["x.js"]);
  assert.equal(t.dirs.get("a").dirs.get("b").stage, "staged");
  assert.equal(t.dirs.get("a").stage, "partial");
  assert.equal(t.stage, "partial");
  assert.equal(t.more, 0);
});

test("tree: no files is an empty, unstaged tree", () => {
  const t = tree([]);
  assert.equal(t.stage, "unstaged"); assert.equal(t.dirs.size, 0); assert.deepEqual(t.files, []);
});

test("tree: past the cap files get no row, and no folder is made just for them", () => {
  const t = tree([f("a/1.js"), f("a/2.js"), f("a/3.js"), f("b/4.js")], 2);
  assert.deepEqual(names(t.dirs.get("a")), ["1.js", "2.js"]);
  assert.equal(t.dirs.has("b"), false);
  assert.equal(t.more, 2);
});

test("tree: a file past the cap still counts in the boxes of the folders shown above it", () => {
  // Stage all ticks "a" only if every file under it is staged, shown or not: its write covers them all.
  const t = tree([f("a/1.js", "staged"), f("a/2.js", "staged"), f("a/sub/3.js", "unstaged"), f("b.js", "staged")], 2);
  assert.equal(t.dirs.get("a").stage, "partial", "a/sub/3.js has no row, but a's box isn't ticked");
  assert.deepEqual(t.dirs.get("a").hidden, ["unstaged"]);
  assert.equal(t.stage, "partial");
  assert.deepEqual(t.hidden, ["staged"], "b.js: no row, counted at the top");
});

test("tree: the cap the sidebar uses is 1,000 rows", () => {
  assert.equal(SHOWN, 1000);
});

test("sharedRow: a folder holding only one folder shares its row with it, all the way down", () => {
  const t = tree([f("a/b/c/x.js", "staged"), f("a/b/c/y.js")]);
  const r = sharedRow("a", t.dirs.get("a"));
  assert.equal(r.label, "a/b/c"); assert.deepEqual(names(r.node), ["x.js", "y.js"]); assert.equal(r.node.stage, "partial");
});

test("sharedRow: a folder with files of its own keeps its own row", () => {
  const t = tree([f("a/x.js"), f("a/b/y.js")]);
  assert.equal(sharedRow("a", t.dirs.get("a")).label, "a");
});

test("sharedRow: a folder holding files past the cap keeps its own row, so its box still counts them", () => {
  const t = tree([f("a/b/1.js", "staged"), f("a/z.js", "unstaged")], 1); // a/z.js has no row
  const r = sharedRow("a", t.dirs.get("a"));
  assert.equal(r.label, "a"); assert.equal(r.node.stage, "partial");
  assert.equal(sharedRow("b", t.dirs.get("a").dirs.get("b")).node.stage, "staged");
});
