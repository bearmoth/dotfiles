// node --test mods/changes-view  (pure helpers only)
import { test } from "node:test";
import assert from "node:assert/strict";
import { ticked } from "./optimistic.js";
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
