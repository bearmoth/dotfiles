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
  // Absolute paths only: git older than 2.13 echoes the unknown --absolute-git-dir back instead.
  if (!r || !g.startsWith("/")) return null;
  return g === r || g.startsWith(r + "/") ? null : g;
}

// A batch of changed paths that can't change what this folder's git status shows, so it needn't
// cost a refresh. In a main checkout the watch also sees .git, and with agents working in linked
// worktrees that is a steady stream: their git dirs (.git/worktrees/*, an index rewritten by every
// git status they run), the shared object store (.git/objects/*), and lock files (index.lock and
// ref locks; the rename into place arrives as its own event). Lock files count only under the git
// dir: yarn.lock in the work tree is a real change. A batch holding the watched folder itself means
// "refresh everything" (watchFolder's bounded batches), and an empty one is never skipped.
export function ignorable(batch, root, gitDir) {
  const r = (root || "").replace(/\/+$/, ""), g = (gitDir || "").replace(/\/+$/, "");
  if (!Array.isArray(batch) || !batch.length || !g) return false;
  return batch.every((path) => {
    const p = path.replace(/\/+$/, "");
    if (p === r) return false;
    return p.startsWith(g + "/worktrees/") || p.startsWith(g + "/objects/") || ((p === g || p.startsWith(g + "/")) && p.endsWith(".lock"));
  });
}

// Waits on one folder until stopped, calling onChange(batch) after each batch of changes. stop() releases
// the pending watch at once (FolderWatch.cancel), so a folder no longer shown isn't held, and the
// 64 watches herdr shares between every mod aren't used up by stale loops. Two things can go wrong,
// and they are kept apart:
// - the watch itself fails (reclaimed, the pool full, over the Linux size limit): expected now and
//   then. run() rejects with it, and the caller falls back on its timer or stays as it is;
// - onChange throws: a bug in the caller's reload, which a spawned task would swallow. It goes to
//   onFault(error) and the watch carries on. A caller that gives no onFault gets the error as
//   run()'s rejection instead, where it can't tell it from a failed watch: always give one.
export function watcher(watchFolder, path) {
  let live = true, pending = null;
  return {
    async run(onChange, onFault) {
      while (live) {
        pending = watchFolder(path);
        const batch = await pending;
        if (!live) break;
        try { onChange(batch); } catch (e) {
          if (!onFault) throw e;
          // A report that itself throws is let go (what it set before throwing stays; a repaint
          // may be all that is lost): rethrowing would end the watch, and herdr
          // would swallow it with the task anyway. (Each mod's tests make a report with a dead cx
          // fail.) Only a throw as onChange is called is caught here; an async onChange's later
          // error would not be.
          try { onFault(e); } catch { /* keep watching */ }
        }
      }
    },
    stop() { live = false; pending?.cancel?.(); },
  };
}
