// Pure helper, no herdr imports (`node --test mods/changes-view` covers it).
import { combine } from "./staging.js";

// How many files get a row. git status can list tens of thousands (an unignored build folder);
// the list beyond this is still known, counted and written, just not drawn. (The notice under the
// list in main.js says "1,000" in words: change both together.)
export const SHOWN = 1000;

// Changed files as nested folders: { dirs: Map(name -> node), files: [{ name, file }], hidden, stage }.
// Only the first `cap` files get a row (and folders are made only for those). A file past the cap
// still counts: its state goes in `hidden` of the deepest folder that has a row, so that folder's
// checkbox (and every one above it) shows what a write on the folder would really cover.
// `more` on the top node: how many files have no row.
export function tree(files, cap = Infinity) {
  const node = () => ({ dirs: new Map(), files: [], hidden: [] }), top = node();
  let rows = 0;
  for (const f of files) {
    const parts = f.path.split("/"), row = rows < cap;
    let n = top;
    for (const p of parts.slice(0, -1)) {
      if (!n.dirs.has(p)) { if (!row) break; n.dirs.set(p, node()); }
      n = n.dirs.get(p);
    }
    if (row) { n.files.push({ name: parts[parts.length - 1], file: f }); rows++; } else n.hidden.push(f.stage);
  }
  // Each folder's checkbox: the combined state of every file under it.
  const fill = (n) => (n.stage = combine([...n.files.map((x) => x.file.stage), ...n.hidden, ...[...n.dirs.values()].map(fill)]));
  fill(top);
  top.more = files.length - rows;
  return top;
}

// A folder holding only one folder shares its row with it ("a/b"), so deep paths don't push every
// change far right. Returns the row's label and the folder it stands for (whose box it shows).
// A folder holding files with no row (past the cap) keeps its own row: its box counts them.
export function sharedRow(name, node) {
  let label = name, n = node;
  while (!n.files.length && !n.hidden.length && n.dirs.size === 1) { const [[c, cd]] = n.dirs; label += `/${c}`; n = cd; }
  return { label, node: n };
}
