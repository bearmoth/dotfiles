// Kept identical in mods/changes-view and mods/viewer (mods cannot import across folders).
// Pure helpers for folder watches: herdr's watchFolder is passed in, so `node --test` covers them.

// In a linked worktree (an agent's), git keeps that worktree's index, HEAD, logs/HEAD and
// COMMIT_EDITMSG in <main>/.git/worktrees/<name>, outside the folder: a git add or a commit there
// changes nothing the folder watch can see. That git dir (`rev-parse --absolute-git-dir`) is then
// worth a second watch; a main checkout's .git is under its folder already. Only that small folder:
// the common .git (objects, every other worktree) would be a lot of events and nothing this view
// needs. A commit's branch ref is in the common dir, but the commit also writes the files above.
export function extraWatch(root, gitDir) {
  const r = (root || "").replace(/\/+$/, ""), g = (gitDir || "").replace(/\/+$/, "");
  if (!r || !g) return null;
  return g === r || g.startsWith(r + "/") ? null : g;
}

// Waits on one folder until stopped, calling onChange after each batch of changes. stop() releases
// the pending watch at once (FolderWatch.cancel), so a folder no longer shown isn't held, and the
// 64 watches herdr shares between every mod aren't used up by stale loops. A watch that fails
// (reclaimed, over the Linux size limit) rejects run(); the caller falls back on its timer.
export function watcher(watchFolder, path) {
  let live = true, pending = null;
  return {
    async run(onChange) {
      while (live) {
        pending = watchFolder(path);
        await pending;
        if (live) onChange();
      }
    },
    stop() { live = false; pending?.cancel?.(); },
  };
}
