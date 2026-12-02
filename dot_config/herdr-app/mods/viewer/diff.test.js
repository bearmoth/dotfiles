// node --test mods/viewer  (pure diff parsing; the mod itself runs inside herdr-app)
import { test } from "node:test";
import assert from "node:assert/strict";
import { SECTION, diffRows, sectionAt, conflictLines, capLines, resolveBlock, splitPatch, hunkPatch, hunkApply, splitRows, canSplit, sideBySide } from "./diff.js";

const lines = [SECTION + "Staged", "@@ -3,2 +3,2 @@", "-a", "+b", " c", SECTION + "Not staged", "@@ -10,1 +10,1 @@", "-x", "+y"];

test("diffRows numbers lines and marks each row's section", () => {
  const rows = diffRows(lines);
  assert.deepEqual(rows.slice(0, 5).map(r => r.kind), ["#", "@", "-", "+", " "]);
  assert.deepEqual(rows.slice(2, 5).map(r => r.number), [3, 3, 4]);
  assert.ok(rows.slice(0, 5).every(r => r.staged === true));
  assert.equal(rows[0].text, "Staged");
});

test("a second section restarts numbering and is not staged", () => {
  const rows = diffRows(lines);
  assert.deepEqual(rows.slice(5).map(r => r.kind), ["#", "@", "-", "+"]);
  assert.deepEqual(rows.slice(7).map(r => r.number), [10, 10]);
  assert.ok(rows.slice(5).every(r => r.staged === false));
});

test("sectionAt finds the header a row sits under", () => {
  const rows = diffRows(lines);
  assert.equal(sectionAt(rows, 0), rows[0]);
  assert.equal(sectionAt(rows, 3), rows[0]);
  assert.equal(sectionAt(rows, rows.length - 1), rows[5]);
  assert.equal(sectionAt(rows, 99), rows[5]);
  assert.equal(sectionAt([], 0), null);
  assert.equal(sectionAt(diffRows(["No changes"]), 0), null);
});

const conflicted = ["a", "b", "c", "d", "<<<<<<< HEAD", "mine", "=======", "theirs", ">>>>>>> feature", "e", "f", "g", "h", "i", "j", "k", "l",
  "<<<<<<< HEAD", "m2", "||||||| base", "b2", "=======", "t2", ">>>>>>> feature", "z"].join("\n") + "\n";

test("conflictLines shows each block with context, numbered by file line", () => {
  const rows = diffRows(conflictLines(conflicted));
  assert.equal(rows[0].kind, "#"); assert.equal(rows[0].text, "Conflicted");
  const kinds = rows.map(r => r.kind).join("");
  assert.equal(kinds, "#@   !<!>!   @   !<!|!>! ");
  const mine = rows.find(r => r.text === "mine"), base = rows.find(r => r.text === "b2"), z = rows.find(r => r.text === "z");
  assert.equal(mine.number, 6); assert.equal(base.number, 21); assert.equal(z.number, 25);
});

test("conflictLines with no markers left says so", () => {
  const lines = conflictLines("all fixed\n");
  assert.equal(lines[0], SECTION + "Conflicted");
  assert.match(lines[1], /No conflicts left/);
});

test("capLines keeps max lines and says how many were cut", () => {
  assert.deepEqual(capLines(["1", "2", "3", "4", "5"], 3), ["1", "2", "3", "… 2 more lines"]);
  assert.deepEqual(capLines(["1"], 3), ["1"]);
});

test("conflict rows get labels from their markers", () => {
  const rows = diffRows(conflictLines(conflicted));
  const marks = rows.filter(r => r.kind === "!").map(r => r.label);
  assert.deepEqual(marks.slice(0, 3), [{ side: "ours", name: "HEAD", block: 0 }, { side: "theirs", name: "feature" }, { side: "end", name: "" }]);
  assert.deepEqual(marks.slice(3), [{ side: "ours", name: "HEAD", block: 1 }, { side: "base", name: "base" }, { side: "theirs", name: "feature" }, { side: "end", name: "" }]);
  assert.ok(rows.filter(r => r.kind === "@").every(r => r.conflict === true));
  assert.equal(diffRows(["@@ -1,2 +1,2 @@"])[0].conflict, false);
});

test("resolveBlock rewrites one conflict block and leaves the rest", () => {
  const ours = resolveBlock(conflicted, 0, "ours");
  assert.ok(ours.includes("d\nmine\ne\n")); assert.ok(!ours.includes("theirs\n>>>")); assert.ok(ours.includes("<<<<<<< HEAD\nm2")); // block 2 untouched
  const theirs = resolveBlock(conflicted, 1, "theirs");
  assert.ok(theirs.includes("l\nt2\nz\n")); assert.ok(theirs.includes("<<<<<<< HEAD\nmine"));
  const both = resolveBlock(conflicted, 1, "both");
  assert.ok(both.includes("l\nm2\nt2\nz\n")); // base dropped
  assert.equal(resolveBlock(resolveBlock(conflicted, 0, "ours"), 0, "ours").includes("<<<<<<<"), false);
  assert.equal(resolveBlock(conflicted, 5, "ours"), null);
});

test("CRLF files: markers still found, line endings kept", () => {
  const crlf = conflicted.replace(/\n/g, "\r\n");
  const rows = diffRows(conflictLines(crlf));
  assert.ok(rows.some(r => r.kind === "!"));
  assert.ok(resolveBlock(crlf, 0, "ours").includes("d\r\nmine\r\ne\r\n"));
});

test("opening marker rows carry their block number", () => {
  const rows = diffRows(conflictLines(conflicted));
  assert.deepEqual(rows.filter(r => r.label?.side === "ours").map(r => r.label.block), [0, 1]);
});

test("conflict marker rows show no line number, content keeps the file's numbering", () => {
  const rows = diffRows(conflictLines("a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> f\nd\n"));
  const nums = rows.filter(r => "<>|!".includes(r.kind) && r.kind).map(r => [r.kind, r.number]);
  assert.deepEqual(nums, [["!", undefined], ["<", 3], ["!", undefined], [">", 5], ["!", undefined]]);
});

const RAW = [
  "diff --git a/R.md b/R.md", "index 1..2 100644", "--- a/R.md", "+++ b/R.md",
  "@@ -3,1 +3,2 @@ intro", " intro 3", "+Install\r",
  "@@ -20,1 +21,2 @@", " usage 20", "+TODO", "\\ No newline at end of file", "",
].join("\n");

test("splitPatch keeps the file header and each hunk, line endings untouched", () => {
  const p = splitPatch(RAW);
  assert.equal(p.header.length, 4);
  assert.equal(p.hunks.length, 2);
  assert.deepEqual(p.hunks[0], ["@@ -3,1 +3,2 @@ intro", " intro 3", "+Install\r"]);
  assert.deepEqual(p.hunks[1], ["@@ -20,1 +21,2 @@", " usage 20", "+TODO", "\\ No newline at end of file"]);
});

test("hunkPatch is the header plus one hunk, newline-terminated; null when out of range", () => {
  const p = splitPatch(RAW);
  assert.equal(hunkPatch(p, 1), "diff --git a/R.md b/R.md\nindex 1..2 100644\n--- a/R.md\n+++ b/R.md\n@@ -20,1 +21,2 @@\n usage 20\n+TODO\n\\ No newline at end of file\n");
  assert.equal(hunkPatch(p, 2), null);
  assert.equal(hunkPatch(splitPatch(""), 0), null);
});

test("@@ rows carry their hunk index, restarting per section", () => {
  const rows = diffRows([SECTION + "Staged", "@@ -1 +1 @@", "+a", SECTION + "Not staged", "@@ -1 +1 @@", "+b", "@@ -5 +5 @@", "+c"]);
  assert.deepEqual(rows.filter(r => r.kind === "@").map(r => [r.staged, r.hunk]), [[true, 0], [false, 0], [false, 1]]);
});

const side = r => r && [r.kind, r.number, r.text];
const split = lines => splitRows(diffRows(lines)).map(r => r.kind === "pair" ? [side(r.left), side(r.right)] : r.kind);

test("splitRows pairs removed with added lines row by row; extras face an empty cell", () => {
  assert.deepEqual(split([SECTION + "Not staged", "@@ -10,4 +10,5 @@", " a", "-b", "-c", "+B", "+C", "+D", " e"]), [
    "#", "@",
    [[" ", 10, "a"], [" ", 10, "a"]],
    [["-", 11, "b"], ["+", 11, "B"]],
    [["-", 12, "c"], ["+", 12, "C"]],
    [null, ["+", 13, "D"]],
    [[" ", 13, "e"], [" ", 14, "e"]],
  ]);
});

test("a removal with nothing added faces an empty cell on the right", () => {
  assert.deepEqual(split(["@@ -30,3 +31,2 @@", " x", "-gone", " y"]), [
    "@", [[" ", 30, "x"], [" ", 31, "x"]], [["-", 31, "gone"], null], [[" ", 32, "y"], [" ", 32, "y"]],
  ]);
});

test("section and hunk rows pass through unchanged, so hunk buttons and the pinned header still find them", () => {
  const rows = diffRows(lines), out = splitRows(rows);
  assert.equal(out[0], rows[0]); assert.equal(out[1], rows[1]);
  assert.equal(sectionAt(out, out.length - 1), rows[5]);
  assert.ok(out.filter(r => r.kind === "pair").every(r => typeof r.staged === "boolean"));
});

test("only ordinary diffs can split: a conflict view stays inline", () => {
  assert.equal(canSplit(diffRows(lines)), true);
  assert.equal(canSplit(diffRows(conflictLines(conflicted))), false);
  assert.equal(canSplit(diffRows([SECTION + "Resolved · will be staged (compared with last commit)", "@@ -1,1 +1,1 @@", "-a", "+b"])), true);
});

test("a whole-file add or delete section stays inline (full width), the same row objects", () => {
  const added = diffRows([SECTION + "Not staged · new file", "@@ -0,0 +1,2 @@", "+a", "+b"]);
  const out = splitRows(added);
  assert.equal(out.length, added.length);
  out.forEach((r, i) => assert.equal(r, added[i]));
  const removed = diffRows([SECTION + "Staged", "@@ -1,2 +0,0 @@", "-a", "-b", "\\ No newline at end of file"]);
  splitRows(removed).forEach((r, i) => assert.equal(r, removed[i]));
});

test("an insertion with context around it still pairs: only a section with no context is whole-file", () => {
  assert.deepEqual(split([SECTION + "Not staged", "@@ -5,2 +5,3 @@", " a", "+new", " b"]), [
    "#", "@", [[" ", 5, "a"], [" ", 5, "a"]], [null, ["+", 6, "new"]], [[" ", 6, "b"], [" ", 7, "b"]],
  ]);
});

test("decided per section: a staged new file then edited is inline above, paired below", () => {
  const rows = diffRows([SECTION + "Staged", "@@ -0,0 +1,2 @@", "+a", "+b", SECTION + "Not staged", "@@ -1,2 +1,2 @@", " a", "-b", "+B"]);
  const out = splitRows(rows);
  assert.deepEqual(out.map(r => r.kind), ["#", "@", "+", "+", "#", "@", "pair", "pair"]);
  out.slice(0, 5).forEach((r, i) => assert.equal(r, rows[i]));
  assert.equal(sectionAt(out, out.length - 1), rows[4]);
});

test("rows before any section header count as a section of their own", () => {
  assert.deepEqual(split(["@@ -0,0 +1,1 @@", "+only"]), ["@", "+"]);
});

test("sideBySide: split rows when some section pairs, else null so the view stays inline", () => {
  assert.equal(sideBySide(diffRows([SECTION + "Not staged · new file", "@@ -0,0 +1,1 @@", "+a"])), null);
  assert.equal(sideBySide(diffRows([SECTION + "Staged", "(no text changes)"])), null);
  assert.equal(sideBySide(diffRows(conflictLines(conflicted))), null);
  const mixed = sideBySide(diffRows(lines));
  assert.ok(mixed.some(r => r.kind === "pair"));
});

test("sideBySide on a staged new file then edited: split, with the new file's + rows the same objects", () => {
  const rows = diffRows([SECTION + "Staged", "@@ -0,0 +1,2 @@", "+a", "+b", SECTION + "Not staged", "@@ -1,2 +1,2 @@", " a", "-b", "+B"]);
  const out = sideBySide(rows);
  assert.notEqual(out, null);
  assert.equal(out[2], rows[2]); assert.equal(out[3], rows[3]);
});

test("whole-file is read from the hunk header: a pure insertion with no context (-U0) still pairs", () => {
  assert.deepEqual(split([SECTION + "Not staged", "@@ -3,0 +4,1 @@", "+new"]), ["#", "@", [null, ["+", 4, "new"]]]);
  assert.deepEqual(split([SECTION + "Not staged", "@@ -4,1 +3,0 @@", "-old"]), ["#", "@", [["-", 4, "old"], null]]);
  // git writes a one-line file's count as nothing: "-0,0 +1" and "-1 +0,0" are still whole files.
  assert.deepEqual(split(["@@ -0,0 +1 @@", "+only"]), ["@", "+"]);
  assert.deepEqual(split(["@@ -1 +0,0 @@", "-only"]), ["@", "-"]);
});

test("hunkApply: staging and unstaging a hunk write git's index; discarding one writes only the working file", () => {
  assert.deepEqual(hunkApply("stage"), { flags: ["--cached"], index: true, stage: true });
  assert.deepEqual(hunkApply("unstage"), { flags: ["--cached", "-R"], index: true, stage: false });
  assert.deepEqual(hunkApply("discard"), { flags: ["-R"], index: false, stage: false });
});
