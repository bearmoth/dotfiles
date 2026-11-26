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
