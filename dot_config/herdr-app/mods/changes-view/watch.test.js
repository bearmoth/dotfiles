// node --test mods/changes-view  (pure helpers only)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { extraWatch, watcher } from "./watch.js";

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

test("watcher: each batch of changes calls back, then it waits again", async () => {
  const { watchFolder, calls } = fakeWatch(), w = watcher(watchFolder, "/r");
  let n = 0; w.run(() => n++);
  calls[0].change(); await tick();
  calls[1].change(); await tick();
  assert.equal(n, 2);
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

test("viewer's copy is identical", () => {
  const url = (p) => new URL(p, import.meta.url);
  assert.equal(readFileSync(url("./watch.js"), "utf8"), readFileSync(url("../viewer/watch.js"), "utf8"));
});
