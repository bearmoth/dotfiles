// node --test mods/changes-view  (pure helpers only; the mod itself runs inside herdr-app)
import { test } from "node:test";
import assert from "node:assert/strict";
import { focusStops, nextStop, commitsOnSubmit, mergeMessage, mergeBox, commitRequest, queuedCommit, stagedSnapshot, notCommitted, withWhy, stopOf, failNote, leftInBox } from "./commitbox.js";

test("focusStops: Stage all, tree, message, Commit, top to bottom", () => {
  assert.deepEqual(focusStops({ hasStageAll: true }), ["all", "tree", "message", "commit"]);
});

test("focusStops: Stage all is left out when it isn't shown", () => {
  assert.deepEqual(focusStops({ hasStageAll: false }), ["tree", "message", "commit"]);
});

test("focusStops: Commit stays a stop whether or not it can act, so the order never shifts", () => {
  // No canCommit input at all: a disabled Commit (mid-refresh, nothing staged) is still visited.
  assert.deepEqual(focusStops({ hasStageAll: true, canCommit: false }), ["all", "tree", "message", "commit"]);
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

test("nextStop: from a stop that has gone away (Stage all just hidden), land on the tree", () => {
  assert.equal(nextStop(["tree", "message", "commit"], "all", 1), "tree");
  assert.equal(nextStop(["tree", "message", "commit"], "all", -1), "tree");
});

test("commitsOnSubmit: Cmd+Enter commits; Enter (and Shift+Enter) only add a line", () => {
  assert.equal(commitsOnSubmit({ secondary: true }), true);
  assert.equal(commitsOnSubmit({ secondary: true, shift: true }), true);
  assert.equal(commitsOnSubmit({}), false);
  assert.equal(commitsOnSubmit({ shift: true }), false);
  assert.equal(commitsOnSubmit({ secondary: false }), false);
  assert.equal(commitsOnSubmit(undefined), false);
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

// mergeBox: what a refresh does to the message box. fromGit is git's message for a merge not
// offered yet ({ text }), offered is the text this folder's box was last filled with.
const MSG = "Merge branch 'feature'";

test("mergeBox: a new merge fills an empty box and remembers what it put there", () => {
  assert.deepEqual(mergeBox({ merging: true, fromGit: { text: MSG }, offered: undefined, message: "" }), { offered: MSG, message: MSG });
  assert.deepEqual(mergeBox({ merging: true, fromGit: { text: MSG }, offered: undefined, message: "  \n" }), { offered: MSG, message: MSG });
});

test("mergeBox: a draft is never overwritten, and isn't remembered as the merge's text", () => {
  assert.deepEqual(mergeBox({ merging: true, fromGit: { text: MSG }, offered: undefined, message: "my draft" }), { offered: undefined, message: null });
});

test("mergeBox: an empty MERGE_MSG offers nothing", () => {
  assert.deepEqual(mergeBox({ merging: true, fromGit: { text: "" }, offered: undefined, message: "" }), { offered: undefined, message: null });
});

test("mergeBox: the same merge, already offered, leaves the box alone (edited or not)", () => {
  assert.deepEqual(mergeBox({ merging: true, fromGit: null, offered: MSG, message: MSG }), { offered: MSG, message: null });
  assert.deepEqual(mergeBox({ merging: true, fromGit: null, offered: MSG, message: MSG + " (fixed)" }), { offered: MSG, message: null });
  assert.deepEqual(mergeBox({ merging: true, fromGit: null, offered: MSG, message: "" }), { offered: MSG, message: null });
});

test("mergeBox: the merge ended (aborted, or committed in a terminal) with the box untouched: clear it", () => {
  assert.deepEqual(mergeBox({ merging: false, fromGit: null, offered: MSG, message: MSG }), { offered: undefined, message: "" });
  // Only surrounding whitespace differs: still untouched.
  assert.deepEqual(mergeBox({ merging: false, fromGit: null, offered: MSG, message: MSG + "\n" }), { offered: undefined, message: "" });
});

test("mergeBox: the merge ended but Phil edited the text: it's his now, keep it", () => {
  assert.deepEqual(mergeBox({ merging: false, fromGit: null, offered: MSG, message: MSG + "\n\nbody" }), { offered: undefined, message: null });
  assert.deepEqual(mergeBox({ merging: false, fromGit: null, offered: MSG, message: "" }), { offered: undefined, message: null });
});

test("mergeBox: no merge and nothing offered: nothing to do", () => {
  assert.deepEqual(mergeBox({ merging: false, fromGit: null, offered: undefined, message: "draft" }), { offered: undefined, message: null });
  assert.deepEqual(mergeBox({ merging: false, fromGit: null, offered: undefined, message: "" }), { offered: undefined, message: null });
});

test("mergeBox: a new merge replaces an earlier merge's untouched text, but not an edited one", () => {
  const next = "Merge branch 'other'";
  assert.deepEqual(mergeBox({ merging: true, fromGit: { text: next }, offered: MSG, message: MSG }), { offered: next, message: next });
  assert.deepEqual(mergeBox({ merging: true, fromGit: { text: "" }, offered: MSG, message: MSG }), { offered: undefined, message: "" });
  assert.deepEqual(mergeBox({ merging: true, fromGit: { text: next }, offered: MSG, message: MSG + "!" }), { offered: undefined, message: null });
});

// commitRequest: what Cmd+Enter (or Commit) does right now.
const ready = { message: "fix the thing", staged: 2, merging: false, conflicts: 0, root: "/r", busy: false, loading: false, writing: false, sameFolder: true };

test("commitRequest: everything in place commits now", () => {
  assert.equal(commitRequest(ready), "commit");
  assert.equal(commitRequest({ ...ready, staged: 0, merging: true }), "commit");
});

test("commitRequest: during a refresh it waits for git's answer instead of doing nothing", () => {
  assert.equal(commitRequest({ ...ready, loading: true }), "wait");
});

test("commitRequest: while a stage write is unfinished it waits: the count includes ticks git hasn't made", () => {
  assert.equal(commitRequest({ ...ready, writing: true }), "wait");
  assert.equal(commitRequest({ ...ready, writing: true, message: "" }), "no");
});

test("commitRequest: no message, nothing staged, conflicts, no repo, busy or another folder: no", () => {
  assert.equal(commitRequest({ ...ready, message: "  \n" }), "no");
  assert.equal(commitRequest({ ...ready, staged: 0 }), "no");
  assert.equal(commitRequest({ ...ready, conflicts: 1 }), "no");
  assert.equal(commitRequest({ ...ready, root: null }), "no");
  assert.equal(commitRequest({ ...ready, busy: true }), "no");
  assert.equal(commitRequest({ ...ready, sameFolder: false }), "no");
  // A reason to refuse wins over waiting: the button already shows it, so nothing is queued.
  assert.equal(commitRequest({ ...ready, loading: true, staged: 0 }), "no");
});

// queuedCommit: a refresh just finished and a commit is queued (every Commit is). stagedThen is
// stagedSnapshot when Phil pressed Commit, stagedNow is the snapshot of git's latest answer, and
// confirmed says that answer comes from a read that started after the press.
const same = { sameVisit: true, loading: false, state: "commit", confirmed: true, stagedThen: "M \ta.js", stagedNow: "M \ta.js" };

test("queuedCommit: git hasn't been read since the press: never commit on what the boxes showed", () => {
  // The refresh that just ended started before the press (a write could have landed after it read).
  assert.equal(queuedCommit({ ...same, confirmed: false, loading: true }), "wait");
  // No read is running and none landed (git failed, or the root is still being looked up): say so.
  assert.equal(queuedCommit({ ...same, confirmed: false }), "unread");
  // Even when what's shown happens to match.
  assert.equal(queuedCommit({ ...same, confirmed: false, stagedNow: same.stagedThen }), "unread");
});

test("queuedCommit: still loading (a stage asked for another refresh): keep waiting", () => {
  assert.equal(queuedCommit({ ...same, loading: true, state: "wait" }), "wait");
});

test("queuedCommit: a write still unfinished after the refresh (commitRequest says wait): keep waiting", () => {
  assert.equal(queuedCommit({ ...same, state: "wait" }), "wait");
});

test("queuedCommit: git's answer still allows it and the staged files are what Phil saw: commit", () => {
  assert.equal(queuedCommit(same), "commit");
});

test("queuedCommit: git's answer no longer allows it: refuse out loud", () => {
  assert.equal(queuedCommit({ ...same, state: "no" }), "refused");
});

test("queuedCommit: something was staged or unstaged meanwhile (box, viewer, terminal): refuse", () => {
  assert.equal(queuedCommit({ ...same, stagedNow: "M \ta.js\nM \tb.js" }), "changed");
  assert.equal(queuedCommit({ ...same, stagedNow: "" }), "changed");
});

test("queuedCommit: Phil moved to another folder meanwhile: drop it, never commit there", () => {
  assert.equal(queuedCommit({ ...same, sameVisit: false }), "drop");
  assert.equal(queuedCommit({ ...same, sameVisit: false, loading: true, state: "wait" }), "drop");
});

// stagedSnapshot: what's staged, as a string to compare. Order and unstaged files don't matter.
test("stagedSnapshot: staged and part-staged files by path, sorted; unstaged and conflicts left out", () => {
  const files = [
    { path: "b.js", stage: "partial" }, { path: "a.js", stage: "staged" },
    { path: "c.js", stage: "unstaged" }, { path: "d.js", stage: "conflict" },
  ];
  assert.equal(stagedSnapshot(files), "a.js\tstaged\nb.js\tpartial");
  assert.equal(stagedSnapshot([...files].reverse()), stagedSnapshot(files));
});

test("stagedSnapshot: ticking a part-staged file whole, or unticking one, changes it", () => {
  const before = stagedSnapshot([{ path: "a.js", stage: "partial" }]);
  assert.notEqual(stagedSnapshot([{ path: "a.js", stage: "staged" }]), before);
  assert.notEqual(stagedSnapshot([{ path: "a.js", stage: "unstaged" }]), before);
});

// notCommitted: the note when a queued commit doesn't run, naming the real reason.
test("notCommitted: refused names what commitRequest objected to", () => {
  assert.equal(notCommitted("refused", { ...ready, message: "" }), "Not committed: the message is empty.");
  assert.equal(notCommitted("refused", { ...ready, conflicts: 1 }), "Not committed: 1 conflict to resolve first.");
  assert.equal(notCommitted("refused", { ...ready, conflicts: 3 }), "Not committed: 3 conflicts to resolve first.");
  assert.equal(notCommitted("refused", { ...ready, staged: 0 }), "Not committed: nothing is staged any more.");
  assert.equal(notCommitted("refused", { ...ready, root: null }), "Not committed: this folder is no longer a git repository.");
});

test("notCommitted: a merge with nothing staged isn't 'nothing staged'", () => {
  assert.notEqual(notCommitted("refused", { ...ready, staged: 0, merging: true, message: "" }), "Not committed: nothing is staged any more.");
});

test("notCommitted: staged files changed, or Phil switched folders", () => {
  assert.equal(notCommitted("changed", ready), "Not committed: what's staged changed while it waited. Check it and commit again.");
  assert.equal(notCommitted("drop", ready), "Not committed: you switched folders before it could run.");
});

test("notCommitted: git couldn't be read after the press", () => {
  assert.equal(notCommitted("unread", ready), "Not committed: git couldn't be read to check what's staged. Try again.");
});

test("notCommitted: no read could start because the folder is still being looked up: say that, not that git failed", () => {
  const inputs = { message: "m", staged: 1, merging: false, conflicts: 0, root: "/r" };
  assert.equal(notCommitted("unread", { ...inputs, lookingUp: true }), "Not committed: the folder in focus was still being looked up when you pressed Commit. Try again.");
  assert.match(notCommitted("unread", inputs), /git couldn't be read/);
  assert.equal(notCommitted("refused", { ...inputs, staged: 0, lookingUp: true }), "Not committed: nothing is staged any more.", "only the unread refusal is reworded");
});

// withWhy: a note from during the wait (a stage that failed: index.lock) is kept, not replaced.
test("withWhy: keeps the reason that arrived during the wait in front of the not-committed note", () => {
  const failed = "Stage failed: index.lock exists";
  assert.equal(withWhy(failed, "Not committed: what's staged changed while it waited. Check it and commit again."),
    "Stage failed: index.lock exists · Not committed: what's staged changed while it waited. Check it and commit again.");
  assert.equal(withWhy(null, "Not committed: x."), "Not committed: x.");
  assert.equal(withWhy(failed, null), failed);
});

test("notCommitted: a commit that runs, or still waits, has no note", () => {
  assert.equal(notCommitted("commit", ready), null);
  assert.equal(notCommitted("wait", ready), null);
});

// stopOf: which Tab stop holds the keyboard, from what has focus.
test("stopOf: the message box, Stage all, Commit, else the tree", () => {
  const none = { typing: false, all: false, commit: false, hasStageAll: true };
  assert.equal(stopOf({ ...none, typing: true }), "message");
  assert.equal(stopOf({ ...none, all: true }), "all");
  assert.equal(stopOf({ ...none, commit: true }), "commit");
  assert.equal(stopOf(none), "tree");
});

test("stopOf: Stage all hidden while it had focus counts as the tree, so j/k still work", () => {
  assert.equal(stopOf({ typing: false, all: true, commit: false, hasStageAll: false }), "tree");
});

// failNote: a failed commit's one-line note. The fixtures are git 2.56's own output, captured from
// `git commit` with a stand-in gpg.ssh.program / gpg.program that fails: git prints the signer's
// stderr as "error: …", then the same generic fatal line for every signing failure.
test("failNote: a signing failure names the signer's error, not git's generic last line", () => {
  // op-ssh-sign (1Password locked or the prompt dismissed).
  const op = new Error("error: 1Password: agent returned an error\n\nfatal: failed to write commit object");
  assert.equal(failNote(op), "Commit failed: 1Password: agent returned an error");
  const gpg = new Error("error: gpg failed to sign the data:\n(no gpg output)\nfatal: failed to write commit object");
  assert.equal(failNote(gpg), "Commit failed: gpg failed to sign the data:");
});

test("failNote: a signer that said nothing falls back to git's last line", () => {
  assert.equal(failNote(new Error("error: \nfatal: failed to write commit object")), "Commit failed: fatal: failed to write commit object");
});

test("failNote: other failures show their last line, without the 'Error: ' prefix", () => {
  assert.equal(failNote(new Error("nothing to commit")), "Commit failed: nothing to commit");
  const who = new Error("Author identity unknown\n\n*** Please tell me who you are.\n\nfatal: unable to auto-detect email address (got 'phil@mac.(none)')");
  assert.equal(failNote(who), "Commit failed: fatal: unable to auto-detect email address (got 'phil@mac.(none)')");
  assert.equal(failNote("plain string"), "Commit failed: plain string");
});

test("leftInBox: the box still holds what was committed: clear it", () => {
  assert.equal(leftInBox("fix the thing", "fix the thing"), "");
  assert.equal(leftInBox("fix the thing\n", " fix the thing "), "", "spaces around it don't count as typing");
});

test("leftInBox: typed on from a new line after the press: only the new text stays", () => {
  assert.equal(leftInBox("fix the thing", "fix the thing\n\nnext: tidy up"), "next: tidy up");
  assert.equal(leftInBox("fix the thing\n", "fix the thing\nnext"), "next");
  assert.equal(leftInBox("  fix the thing ", " fix the thing \r\nnext"), "next", "spaces round the committed text don't matter");
});

test("leftInBox: the kept text keeps its own indentation; a message with a body works the same", () => {
  assert.equal(leftInBox("fix", "fix\n\n  - bullet\n  - two"), "  - bullet\n  - two");
  assert.equal(leftInBox("fix\n\nbody", "fix\n\nbody\nmore"), "more");
});

test("leftInBox: carried on along the same line: can't be told from a new message that starts alike, so keep all of it", () => {
  assert.equal(leftInBox("fix the thing", "fix the thing and more"), "fix the thing and more");
  assert.equal(leftInBox("wip", "wip on the parser"), "wip on the parser");
  assert.equal(leftInBox("a", "  b"), "  b", "kept exactly as typed");
});

test("leftInBox: the committed text grew in place (a word finished, a typo fixed): keep all of it, never a fragment", () => {
  assert.equal(leftInBox("fix the thing", "fix the things"), "fix the things");
  assert.equal(leftInBox("fix", "fixup! x"), "fixup! x");
});

test("leftInBox: the text was replaced or edited in the middle: it's Phil's, keep all of it", () => {
  assert.equal(leftInBox("fix the thing", "next commit"), "next commit");
  assert.equal(leftInBox("fix the thing", "fix that thing"), "fix that thing");
  assert.equal(leftInBox("fix the thing", "fix the"), "fix the", "part of it deleted: not what was committed");
});

test("leftInBox: the box was emptied meanwhile: it stays empty", () => {
  assert.equal(leftInBox("fix the thing", ""), "");
});

test("stagedSnapshot: a merge in progress is part of it, so one that ends or starts meanwhile shows", () => {
  const files = [{ path: "a.js", stage: "staged" }];
  assert.notEqual(stagedSnapshot(files, true), stagedSnapshot(files, false));
  assert.equal(stagedSnapshot(files, false), stagedSnapshot(files));
  assert.notEqual(stagedSnapshot([], true), stagedSnapshot([{ path: "merge", stage: "staged" }], false), "a file can't pass for it");
});
