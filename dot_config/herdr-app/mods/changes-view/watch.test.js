// node --test mods/changes-view  (pure helpers only)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { extraWatch, watcher, ignorable } from "./watch.js";

test("extraWatch: a main checkout's .git is under its folder, so one watch covers it", () => {
  assert.equal(extraWatch("/a/b", "/a/b/.git"), null);
  assert.equal(extraWatch("/a/b/", "/a/b/.git/"), null);
});

test("extraWatch: a linked worktree's git dir lives in the main repo's .git, so watch it too", () => {
  assert.equal(extraWatch("/w/agent-1", "/repo/.git/worktrees/agent-1"), "/repo/.git/worktrees/agent-1");
  assert.equal(extraWatch("/a/sub", "/a/.git/modules/sub"), "/a/.git/modules/sub"); // a submodule too
});

test("extraWatch: a folder whose name only starts the same is not 'under' it", () => {
  assert.equal(extraWatch("/a/b", "/a/bc/.git"), "/a/bc/.git");
});

test("extraWatch: an old git (before 2.13) echoes --absolute-git-dir back: not a path, not watched", () => {
  assert.equal(extraWatch("/a/b", "--absolute-git-dir"), null);
  assert.equal(extraWatch("/a/b", ".git"), null);
});

test("extraWatch: nothing to go on, nothing extra", () => {
  assert.equal(extraWatch("/a/b", ""), null);
  assert.equal(extraWatch("", "/x/.git"), null);
});

// A fake watchFolder: each call returns a pending FolderWatch the test resolves (a change) or cancels.
function fakeWatch() {
  const calls = [];
  const watchFolder = (path) => {
    let resolve, reject;
    const p = new Promise((res, rej) => { resolve = res; reject = rej; });
    p.cancel = () => { p.cancelled = true; resolve([]); };
    calls.push({ path, p, change: () => resolve([path]), fail: () => reject(new Error("gone")) });
    return p;
  };
  return { watchFolder, calls };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("watcher: each batch of changes calls back with the batch, then it waits again", async () => {
  const { watchFolder, calls } = fakeWatch(), w = watcher(watchFolder, "/r"), got = [];
  w.run((batch) => got.push(batch));
  calls[0].change(); await tick();
  calls[1].change(); await tick();
  assert.deepEqual(got, [["/r"], ["/r"]]);
  assert.equal(calls.length, 3);
});

test("watcher: stop() cancels the pending watch at once and calls nothing more", async () => {
  const { watchFolder, calls } = fakeWatch(), w = watcher(watchFolder, "/r");
  let n = 0; const done = w.run(() => n++);
  w.stop();
  assert.equal(calls[0].p.cancelled, true);
  await done;
  assert.equal(n, 0);
  assert.equal(calls.length, 1);
});

test("watcher: a watch that fails (reclaimed, too many folders) ends the run with that error", async () => {
  const { watchFolder, calls } = fakeWatch(), w = watcher(watchFolder, "/r");
  const done = w.run(() => {});
  calls[0].fail();
  await assert.rejects(done, /gone/);
});

test("watcher: an error thrown by the callback is the caller's fault, not the watch's: it is handed over and the watch goes on", async () => {
  const { watchFolder, calls } = fakeWatch(), w = watcher(watchFolder, "/r"), got = [], faults = [];
  let failed = false;
  w.run((batch) => { if (!got.length) { got.push("threw"); throw new Error("cx is no longer valid"); } got.push(batch); }, (e) => faults.push(String(e)))
    .catch(() => { failed = true; });
  calls[0].change(); await tick();
  calls[1].change(); await tick();
  assert.deepEqual(got, ["threw", ["/r"]]);
  assert.deepEqual(faults, ["Error: cx is no longer valid"]);
  assert.equal(failed, false); assert.equal(calls.length, 3);
});

test("watcher: a watch that fails is not a fault: the run ends with the watch's error and the fault handler isn't called", async () => {
  const { watchFolder, calls } = fakeWatch(), w = watcher(watchFolder, "/r"), faults = [];
  const done = w.run(() => {}, (e) => faults.push(e));
  calls[0].fail();
  await assert.rejects(done, /gone/);
  assert.deepEqual(faults, []);
});

test("watcher: with no fault handler given, a callback's error ends the run with that error (never swallowed)", async () => {
  const { watchFolder, calls } = fakeWatch(), w = watcher(watchFolder, "/r");
  const done = w.run(() => { throw new Error("boom"); });
  calls[0].change();
  await assert.rejects(done, /boom/);
});

test("watcher: a fault handler that itself throws doesn't end the watch", async () => {
  const { watchFolder, calls } = fakeWatch(), w = watcher(watchFolder, "/r");
  let n = 0, failed = false;
  w.run(() => { n++; throw new Error("boom"); }, () => { throw new Error("worse"); }).catch(() => { failed = true; });
  calls[0].change(); await tick(); calls[1].change(); await tick();
  assert.equal(n, 2); assert.equal(failed, false);
});

// A main checkout of the big repo: 58 agents' worktrees keep their git dirs under its .git.
const R = "/m", G = "/m/.git";
test("ignorable: other worktrees' git dirs, shared objects and lock files under .git wake nothing", () => {
  assert.equal(ignorable(["/m/.git/worktrees/agent-3/index", "/m/.git/worktrees/agent-3/index.lock"], R, G), true);
  assert.equal(ignorable(["/m/.git/objects/ab/cdef", "/m/.git/objects/pack/tmp_pack_x"], R, G), true);
  assert.equal(ignorable(["/m/.git/index.lock", "/m/.git/refs/heads/x.lock"], R, G), true);
});

test("ignorable: anything that can change this checkout's status still refreshes", () => {
  assert.equal(ignorable(["/m/.git/index"], R, G), false); // index.lock renamed into place
  assert.equal(ignorable(["/m/.git/HEAD", "/m/.git/objects/ab/cd"], R, G), false); // one real path is enough
  assert.equal(ignorable(["/m/src/a.js"], R, G), false);
  assert.equal(ignorable(["/m/yarn.lock"], R, G), false); // a work-tree file that happens to end in .lock
  assert.equal(ignorable(["/m/.git/worktreesx/a"], R, G), false);
});

test("ignorable: a batch holding the root means 'refresh everything'; an empty one is never skipped", () => {
  assert.equal(ignorable(["/m", "/m/.git/objects/ab/cd"], R, G), false);
  assert.equal(ignorable(["/m/", "/m/.git/objects/ab/cd"], R, G), false);
  assert.equal(ignorable([], R, G), false);
  assert.equal(ignorable(undefined, R, G), false);
});

test("ignorable: a linked worktree's own git dir watch skips its lock files only", () => {
  const g = "/m/.git/worktrees/agent-3";
  assert.equal(ignorable([`${g}/index.lock`], g, g), true);
  assert.equal(ignorable([`${g}/index`], g, g), false);
  assert.equal(ignorable([g], g, g), false);
});

test("viewer's copy is identical", () => {
  const url = (p) => new URL(p, import.meta.url);
  assert.equal(readFileSync(url("./watch.js"), "utf8"), readFileSync(url("../viewer/watch.js"), "utf8"));
});
