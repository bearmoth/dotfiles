// Pure helpers for the commit area: no herdr imports, so `node --test mods/changes-view` covers them.

// What Tab visits, top to bottom: the Stage all button, the file tree (one stop), the message box,
// the Commit button. Stage all is skipped when it isn't shown. Commit is always a stop, even while
// disabled: it flickers off during every refresh, and the order mustn't change under Phil's fingers.
export function focusStops({ hasStageAll }) {
  return [...(hasStageAll ? ["all"] : []), "tree", "message", "commit"];
}

// The stop after (dir 1) or before (dir -1) the current one, wrapping round. From a stop that has
// just gone away (Stage all hidden while focused) it lands on the tree.
export function nextStop(stops, current, dir) {
  const i = stops.indexOf(current);
  if (i < 0) return "tree";
  return stops[(i + dir + stops.length) % stops.length];
}

// The message box's submit: Enter alone adds a line (the textarea does that); Cmd+Enter (the
// submit event's `secondary`) commits.
export function commitsOnSubmit(e) {
  return Boolean(e?.secondary);
}

// git's own message for a merge in progress (.git/MERGE_MSG), cleaned the way `git commit` would
// before it is used: comment lines dropped, no trailing blank lines. Empty when nothing is left.
export function mergeMessage(raw) {
  if (!raw) return "";
  return raw.replace(/\r\n/g, "\n").split("\n").filter((l) => !l.startsWith("#")).join("\n").trim();
}

// What a refresh does to the message box around a merge. `fromGit` is git's message for a merge
// not offered yet ({ text }, else null); `offered` is the text this folder's box was last filled
// with. Returns the new `offered` and the box's new value (null: leave it alone).
// - A new merge fills an empty box, never a draft.
// - When the merge ends (aborted, or committed in a terminal) and the box still holds exactly the
//   offered text, it's cleared, so the next ordinary commit doesn't go out as "Merge branch …".
//   Text Phil has edited is his and stays.
export function mergeBox({ merging, fromGit, offered, message }) {
  const untouched = offered !== undefined && message.trim() === offered.trim();
  const free = !message.trim() || untouched;
  if (merging && !fromGit) return { offered, message: null };
  if (merging && free && fromGit.text) return { offered: fromGit.text, message: fromGit.text };
  return { offered: undefined, message: untouched ? "" : null };
}

// What Cmd+Enter (or Commit) may do now: "no", or else it is queued (queuedCommit) and "commit" or
// "wait" says whether anything still blocks it: a refresh in flight (its answer may change what's
// staged; in a big repo refreshes take a second or two and come often) or a stage write running.
export function commitRequest({ message, staged, merging, conflicts, root, busy, loading, writing, sameFolder }) {
  if (!message.trim() || !root || busy || !(staged || merging) || conflicts || !sameFolder) return "no";
  // `staged` counts ticks too: while a stage write runs (`writing`), git may not have made them.
  return loading || writing ? "wait" : "commit";
}

// What stays in the message box once a commit has gone through. `pressed` is the box's text at the
// press (what was committed); `box` is its text now. Spaces round the committed text don't count.
// Unchanged, it is cleared. Text typed on from a new line after it stays, without the part that
// was committed and the blank lines between. Anything else (replaced, edited in the middle, part
// deleted, carried on along the same line) is Phil's next message, or can't be told apart from
// one: the box is left exactly as it is. (Known limit: a new message whose first lines are the
// whole committed one loses them.)
export function leftInBox(pressed, box) {
  const done = pressed.trim(), now = box.trimStart(), rest = now.slice(done.length);
  if (now.trim() === done) return "";
  return now.startsWith(done) && /^[ \t]*\r?\n/.test(rest) ? rest.replace(/^([ \t]*\r?\n)+/, "") : box;
}

// A refresh has finished and a commit is queued: every Commit is, so it never runs on the boxes
// alone (they may be behind git: a write from before a folder switch, a viewer hunk, a terminal).
// `state` is commitRequest's answer now; `confirmed` says git's answer comes from a read that
// started after the press. Waits on while a refresh or a stage write runs (each ends in a refresh),
// and is dropped if Phil has moved to another folder: it must never commit somewhere else. If what
// git has staged is not what Phil saw when he pressed Commit, it is refused rather than commit a
// surprise; so is a commit no read could confirm ("unread").
export function queuedCommit({ sameVisit, loading, state, confirmed, stagedThen, stagedNow }) {
  if (!sameVisit) return "drop";
  if (loading || state === "wait") return "wait";
  if (!confirmed) return "unread";
  if (state !== "commit") return "refused";
  return stagedThen === stagedNow ? "commit" : "changed";
}

// What's staged, to compare across a wait: each staged or part-staged file with its state, and
// whether a merge is in progress (the commit would be a merge commit, with the merge's message;
// not which merge: one replaced by another meanwhile would pass, if nothing staged differs).
// (A hunk staged on a file that stays part-staged doesn't show here; that needs the index.)
export function stagedSnapshot(files, merging = false) {
  const staged = files.filter((f) => f.stage === "staged" || f.stage === "partial").map((f) => `${f.path}\t${f.stage}`).sort().join("\n");
  return merging ? `${staged}\n\tmerging` : staged;
}

// The note when a queued commit doesn't run (queuedCommit's outcome), with the real reason.
// The inputs are commitRequest's, plus lookingUp: at the press the folder in focus had no known
// root yet, which is why no read could start (nothing failed). A dropped one is kept per folder
// and shown on return.
export function notCommitted(outcome, { message, staged, merging, conflicts, root, lookingUp = false }) {
  if (outcome === "drop") return "Not committed: you switched folders before it could run.";
  if (outcome === "changed") return "Not committed: what's staged changed while it waited. Check it and commit again.";
  if (outcome === "unread" && lookingUp) return "Not committed: the folder in focus was still being looked up when you pressed Commit. Try again.";
  if (outcome === "unread") return "Not committed: git couldn't be read to check what's staged. Try again.";
  if (outcome !== "refused") return null;
  const why = !root ? "this folder is no longer a git repository"
    : !message.trim() ? "the message is empty"
    : conflicts ? `${conflicts} conflict${conflicts === 1 ? "" : "s"} to resolve first`
    : !(staged || merging) ? "nothing is staged any more"
    : "the changes moved while git was reading";
  return `Not committed: ${why}.`;
}

// A note that arrived during the wait (the stage that failed: index.lock) stays in front of the
// not-committed one, so the reason isn't lost. commit() clears the note when it queues.
export const withWhy = (earlier, note) => [earlier, note].filter(Boolean).join(" · ") || null;

// Which Tab stop holds the keyboard. Stage all that vanished while focused (everything got
// committed) counts as the tree, so the tree's keys keep working; render moves the focus there.
export function stopOf({ typing, all, commit, hasStageAll }) {
  return typing ? "message" : all && hasStageAll ? "all" : commit ? "commit" : "tree";
}

// A failed commit as a one-line note. git can print several lines. A signing failure (1Password
// locked, gpg) always ends in the same "fatal: failed to write commit object", so the signer's own
// "error: …" line is the one that says what to do; otherwise the last line says what happened.
export function failNote(e) {
  const lines = String(e).replace(/^Error: /, "").split("\n").map((l) => l.trim()).filter(Boolean);
  const said = lines.find((l) => /^error: \S/.test(l));
  return `Commit failed: ${said ? said.slice("error: ".length) : lines[lines.length - 1] ?? "unknown error"}`;
}
