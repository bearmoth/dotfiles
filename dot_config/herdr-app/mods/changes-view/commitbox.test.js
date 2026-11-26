// node --test mods/changes-view  (pure helpers only; the mod itself runs inside herdr-app)
import { test } from "node:test";
import assert from "node:assert/strict";
import { focusStops, nextStop, mergeMessage } from "./commitbox.js";

test("focusStops: Stage all, tree, message, Commit, top to bottom", () => {
  assert.deepEqual(focusStops({ hasStageAll: true, canCommit: true }), ["all", "tree", "message", "commit"]);
});

test("focusStops: Stage all is left out when it isn't shown, Commit when it's disabled", () => {
  assert.deepEqual(focusStops({ hasStageAll: false, canCommit: true }), ["tree", "message", "commit"]);
  assert.deepEqual(focusStops({ hasStageAll: true, canCommit: false }), ["all", "tree", "message"]);
  assert.deepEqual(focusStops({ hasStageAll: false, canCommit: false }), ["tree", "message"]);
});

test("nextStop: Tab goes forward and wraps, Shift+Tab goes back and wraps", () => {
  const s = ["all", "tree", "message", "commit"];
  assert.equal(nextStop(s, "all", 1), "tree");
  assert.equal(nextStop(s, "tree", 1), "message");
  assert.equal(nextStop(s, "message", 1), "commit");
  assert.equal(nextStop(s, "commit", 1), "all");
  assert.equal(nextStop(s, "all", -1), "commit");
  assert.equal(nextStop(s, "message", -1), "tree");
});

test("nextStop: from a stop that has gone away (Commit just disabled), land on the tree", () => {
  assert.equal(nextStop(["all", "tree", "message"], "commit", 1), "tree");
  assert.equal(nextStop(["all", "tree", "message"], "commit", -1), "tree");
});

test("mergeMessage: git's MERGE_MSG without its comment lines", () => {
  const raw = "Merge branch 'feature'\n\n# Conflicts:\n#\tsrc/app.js\n";
  assert.equal(mergeMessage(raw), "Merge branch 'feature'");
});

test("mergeMessage: keeps a body, drops comments, trims trailing blank lines", () => {
  assert.equal(mergeMessage("Merge branch 'a' into b\n\nbody line\n\n#\n# Conflicts:\n#\tx\n\n"), "Merge branch 'a' into b\n\nbody line");
});

test("mergeMessage: nothing left means an empty message", () => {
  assert.equal(mergeMessage("# only a comment\n"), "");
  assert.equal(mergeMessage(""), "");
  assert.equal(mergeMessage(null), "");
});

test("mergeMessage: a # inside a line is kept; CRLF is fine", () => {
  assert.equal(mergeMessage("Merge #12 into main\r\n# Conflicts:\r\n"), "Merge #12 into main");
});
