// The commit wiring in main.js, driven in node with herdr and gpui faked (testing/). commitbox.js
// and optimistic.js hold the decisions and have their own tests; this checks that main.js feeds
// them the right facts at the right moments: what a press records, which read confirms it, what
// runs when. Needs Node 22.15+ or 23.5+ (module.registerHooks). Limits:
// - no rendering, focus, real git or real timing (testing/herdr.js says what the fake git models);
//   a missing cx.notify() (a repaint that never comes) can't be seen;
// - the viewer's signals are handed to heard() by hand: render's reading of the shared values
//   (since(), the timer that calls heard) isn't exercised (what the viewer really sends for a
//   hunk is checked in mods/viewer/wiring.test.js);
// - ui.committing() restates render's own expression for the button, so it can drift from render;
// - every fake folder is its own repo root, apart from one put inside a repo for the root lookup
//   (world.inside), so mixing up a folder and its root mostly wouldn't show;
// - main.js keeps module state (the folder roots it has looked up) across the tests in this file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const stub = (f) => new URL(`./testing/${f}`, import.meta.url).href;
const stubs = { herdr: stub("herdr.js"), "gpui-kit": stub("gpui.js"), "gpui-base": stub("gpui.js") };
registerHooks({ resolve: (spec, context, next) => (stubs[spec] ? { url: stubs[spec], shortCircuit: true } : next(spec, context)) });
const { default: Changes } = await import("./main.js");
const { world, reset, release, commits, fire, shared } = await import("./testing/herdr.js");
const { runtime } = await import("./testing/gpui.js");

// Long enough for every chain of awaits in main.js to run out (a refresh is about ten deep). Too
// short would show as a test finding a read or a commit "not yet" done that then passes when re-run.
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };
// A sidebar showing folder /A (or the first repo), loaded, with "msg" typed in the box.
// repos null: the test has set the world up itself (reset) and it is left as it is.
async function boot(repos, { merging, machine = null, message = "msg" } = {}) {
  if (repos) reset(repos); world.machine = machine; if (merging) world.merging[world.cwd] = true;
  const rt = runtime(), c = new Changes();
  c.dirStates = new Map(); // render fills this (stage() hands it to the stage log); nothing renders here
  rt.call((cx) => c.init({}, cx)); await settle();
  rt.call((cx) => c.refresh(cx)); await settle();
  const ui = {
    c, rt,
    type(text) { c.input.set_value(text); rt.call((cx) => c.input.emit("change", {}, cx)); },
    press: () => rt.call((cx) => c.commit(cx)),
    stage: (paths, on = true) => rt.call((cx) => c.stage(paths, on, cx)),
    refresh: () => rt.call((cx) => c.refresh(cx)),
    async go(cwd) { world.cwd = cwd; ui.refresh(); await settle(); ui.refresh(); await settle(); },
    hear(starts, ends) { rt.call((cx) => c.heard(starts, ends, cx)); },
    reads: () => world.log.filter((l) => l.cmd === "status").length,
    committing: () => c.busy || c.queuedHere(), // what render shows as "Committing…"
    // readFailed: the test made a read fail, so the panel's own error line is expected.
    done({ readFailed = false } = {}) {
      assert.deepEqual(rt.errors.map(String), [], "no error in a spawned task");
      assert.deepEqual(rt.misuse, [], "no cx used after its call or task ended");
      if (!readFailed) assert.equal(c.error ?? null, null, "no read failed");
    },
  };
  if (message !== null) ui.type(message);
  world.log.length = 0;
  return ui;
}
const viewer = (extra) => ({ root: "/A", on: null, src: "viewer", n: Date.now(), ...extra });
const two = () => ({ "/A": { "a.js": " M", "b.js": "M " } });

test("a press commits what's staged, with the message, after a read begun at the press", async () => {
  const ui = await boot(two());
  ui.press(); assert.equal(commits().length, 0, "never on the press itself"); assert.equal(ui.committing(), true);
  await settle();
  assert.deepEqual(world.log.map((l) => l.cmd), ["status", "commit", "status"]);
  assert.deepEqual(commits(), [{ cmd: "commit", cwd: "/A", on: null, args: ["commit", "-m", "msg"], message: "msg", files: ["b.js"], merge: false, ok: true }]);
  assert.equal(JSON.parse(shared("git.changed")).at(-1).root, "/A", "and the viewer is told the index changed");
  assert.equal(ui.c.message, ""); assert.equal(ui.c.input.value(), ""); assert.equal(ui.c.note, null);
  ui.done();
});

test("the read after the press fails while nothing is being looked up: the reason is that git couldn't be read", async () => {
  const ui = await boot(two());
  world.fail.add("status"); ui.press(); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /Not committed: git couldn't be read/);
  assert.equal(ui.c.message, "msg"); assert.equal(ui.committing(), false);
  ui.done({ readFailed: true });
});

test("a read already running at the press doesn't count: the commit waits for one begun after it", async () => {
  const ui = await boot(two());
  world.hold.add("status"); ui.refresh(); await settle(); // a read from before the press, in flight
  ui.press(); await settle();
  release("status"); await settle(); // the old read lands
  assert.equal(commits().length, 0, "not on the read from before the press");
  assert.equal(ui.reads(), 2, "a second read was started");
  release("status"); await settle();
  assert.deepEqual(commits().map((l) => l.files), [["b.js"]]);
  ui.done();
});

test("a read already running at the press lands, and the one begun after it fails: no commit", async () => {
  const ui = await boot(two());
  world.hold.add("status"); ui.refresh(); await settle();
  ui.press(); await settle();
  world.fail.add("status"); release("status"); await settle(); // the old read lands; the re-read fails
  assert.equal(commits().length, 0, "the old read's answer is not a read since the press");
  assert.match(ui.c.note, /Not committed: git couldn't be read/);
  ui.done({ readFailed: true });
});

test("the folder watch fires while the press's read is in flight: one more read decides", async () => {
  const ui = await boot(two());
  world.hold.add("status"); ui.press(); await settle();
  world.repos["/A"]["a.js"] = "M "; fire("/A", ["/A/.git/index"]); await settle(); // git add in a terminal, after status read the index
  world.hold.clear(); release("status"); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /what's staged changed/);
  ui.done();
});

test("staged in a terminal after the press: refused, because it isn't what Phil saw", async () => {
  const ui = await boot(two());
  world.hold.add("status"); ui.refresh(); await settle();
  ui.press(); await settle();
  world.repos["/A"]["a.js"] = "M "; // git add a.js elsewhere, after the first read read the index
  release("status"); await settle(); world.hold.clear(); release("status"); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /what's staged changed/);
  assert.equal(ui.c.message, "msg");
  ui.done();
});

test("a press while a stage write runs waits for it, then commits what it staged", async () => {
  const ui = await boot(two());
  world.hold.add("write"); ui.stage(["a.js"]); await settle();
  ui.press(); await settle();
  assert.equal(commits().length, 0, "the tick is only a prediction"); assert.equal(ui.committing(), true);
  release("write"); await settle();
  assert.deepEqual(commits().map((l) => l.files), [["a.js", "b.js"]]);
  ui.done();
});

test("the stage write fails: no commit, and the reason is kept in front", async () => {
  const ui = await boot(two());
  world.hold.add("write"); world.fail.add("write"); ui.stage(["a.js"]); await settle();
  ui.press(); await settle();
  release("write"); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /^Stage failed: index\.lock held.* · Not committed: what's staged changed/);
  ui.done();
});

test("a viewer file stage that was heard: the commit waits until the viewer says it's done", async () => {
  const ui = await boot(two());
  ui.hear([viewer({ paths: ["a.js"], stage: true, op: "v1" })], []); await settle();
  ui.press(); await settle();
  assert.equal(commits().length, 0);
  world.repos["/A"]["a.js"] = "M ";
  ui.hear([], [viewer({ paths: ["a.js"], op: "v1", ok: true })]); await settle();
  assert.deepEqual(commits().map((l) => l.files), [["a.js", "b.js"]]);
  ui.done();
});

test("a viewer write ends while the read is in flight: that read is thrown away, the next one decides", async () => {
  const ui = await boot({ "/A": { "a.js": "MM", "b.js": "M " } });
  world.hold.add("status"); ui.press(); await settle();
  ui.hear([], [viewer({ paths: ["a.js"] })]); await settle(); // a hunk: no op, no tick
  world.hold.clear(); release("status"); await settle();
  assert.equal(ui.reads(), 3, "the press's read, one more after the hunk, one after the commit");
  assert.deepEqual(world.log.map((l) => l.cmd), ["status", "status", "commit", "status"]);
  ui.done();
});

test("a viewer write ends late in the read, after status has answered: the re-read sees it and the commit is refused", async () => {
  const ui = await boot({ "/A": { "a.js": "MM", "b.js": "M " } });
  world.hold.add("merge"); ui.press(); await settle();
  world.repos["/A"]["a.js"] = "M "; // the hunk staged the rest of a.js: status already read it as part-staged
  ui.hear([], [viewer({ paths: ["a.js"] })]); await settle();
  world.hold.clear(); while (world.held.merge.length) { release("merge"); await settle(); }
  assert.equal(commits().length, 0, "not on the read that predates the hunk");
  assert.match(ui.c.note, /what's staged changed/);
  ui.done();
});

test("a viewer write ends late in the read and the re-read fails: the stale read confirms nothing", async () => {
  const ui = await boot({ "/A": { "a.js": "MM", "b.js": "M " } });
  world.hold.add("merge"); ui.press(); await settle();
  ui.hear([], [viewer({ paths: ["a.js"] })]); await settle();
  world.fail.add("status"); world.hold.clear(); release("merge"); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /Not committed: git couldn't be read/);
  ui.done({ readFailed: true });
});

test("switching folders while it waits drops the commit, and says so on return", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": "M " } });
  world.hold.add("status"); ui.press(); await settle();
  await ui.go("/B");
  world.hold.clear(); while (world.held.status.length) { release("status"); await settle(); }
  assert.equal(commits().length, 0, "never in the folder Phil moved to, nor behind his back in the one he left");
  await ui.go("/A");
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /Not committed: you switched folders/);
  ui.press(); await settle(); // said once: the next commit goes through and the note is gone
  assert.equal(commits().length, 1); assert.equal(ui.c.note, null);
  ui.done();
});

test("a slow read from the folder just left is not shown in the new folder, and doesn't end its loading", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": "M " } });
  world.hold.add("status"); ui.refresh(); await settle(); // A's read, in flight
  await ui.go("/B"); // B's own read is held behind it
  const reads = ui.reads(); release("status"); await settle(); // A's read lands
  assert.deepEqual(ui.c.files, [], "A's files aren't B's"); assert.equal(ui.c.loading, true, "B's read is still running");
  assert.equal(ui.reads(), reads, "and A's read ending starts nothing in B");
  world.hold.clear(); release("status"); await settle();
  assert.deepEqual(ui.c.files.map((f) => f.path), ["z.js"]); assert.equal(ui.c.loading, false);
  ui.done();
});

test("the folder just left turns out not to be a repository: the new folder isn't told so", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": "M " } });
  world.hold.add("top"); ui.refresh(); await settle(); // A's read, held at its first step
  delete world.repos["/A"]; await ui.go("/B");
  release("top"); await settle(); // A's answer: not a repository
  assert.equal(ui.c.error ?? null, null);
  world.hold.clear(); release("top"); await settle();
  assert.deepEqual(ui.c.files.map((f) => f.path), ["z.js"]);
  ui.done();
});

test("leaving the folder and coming back while it waits drops the commit too: it is a new visit", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": "M " } });
  world.hold.add("status"); ui.press(); await settle();
  await ui.go("/B"); await ui.go("/A"); assert.equal(ui.committing(), false);
  release("status"); await settle(); // the first visit's read lands in the second visit
  assert.deepEqual(ui.c.files, [], "an earlier visit's answer isn't this visit's");
  world.hold.clear(); while (world.held.status.length) { release("status"); await settle(); }
  assert.deepEqual(ui.c.files.map((f) => f.path), ["a.js", "b.js"]);
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /Not committed: you switched folders/);
  ui.done();
});

test("a commit in one folder waits for a stage still running in the folder just left", async () => {
  const ui = await boot({ "/A": { "a.js": " M" }, "/B": { "z.js": "M " } });
  world.hold.add("write"); ui.stage(["a.js"]); await settle();
  await ui.go("/B"); ui.type("msg");
  ui.press(); await settle();
  assert.equal(commits().length, 0);
  release("write"); await settle();
  assert.deepEqual(commits().map((l) => [l.cwd, l.files]), [["/B", ["z.js"]]]);
  ui.done();
});

test("the same repo in another space: a stage still running from the first space is waited for and read", async () => {
  const ui = await boot(two());
  world.hold.add("write"); ui.stage(["a.js"]); await settle();
  world.space = "other"; ui.refresh(); await settle(); ui.type("msg"); // same folder, a new visit: the tick is forgotten
  assert.equal(ui.c.files.find((f) => f.path === "a.js").stage, "unstaged");
  ui.press(); await settle();
  release("write"); await settle();
  assert.equal(commits().length, 0, "a.js went in after the press: not what Phil saw");
  assert.match(ui.c.note, /what's staged changed/);
  ui.done();
});

test("a press when no read can start (the folder's root is still being looked up) is refused out loud", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/never-resolves": { "c.js": "M " } });
  // (This leaves the folder's lookup held for good, in main.js's module state: no other test may use it.)
  world.hold.add("root"); world.cwd = "/never-resolves"; // moved, and the panel hasn't caught up
  ui.press(); await settle();
  assert.equal(commits().length, 0);
  assert.equal(ui.c.note, "Not committed: git wasn't read, because the folder in focus was being looked up. Try again."); assert.equal(ui.committing(), false);
  ui.done();
});

test("in the message box, Cmd+Enter commits and Enter alone doesn't", async () => {
  const ui = await boot(two());
  ui.rt.call((cx) => ui.c.input.emit("submit", {}, cx)); await settle();
  assert.equal(commits().length, 0);
  ui.rt.call((cx) => ui.c.input.emit("submit", { secondary: true }, cx)); await settle();
  assert.equal(commits().length, 1);
  ui.done();
});

test("a folder on another machine: the reads, the stage and the commit all go to that machine", async () => {
  const ui = await boot(two(), { machine: "box" });
  ui.stage(["a.js"]); await settle(); ui.press(); await settle();
  assert.deepEqual(world.log.map((l) => [l.cmd, l.on]), [["add start", "box"], ["add", "box"], ["status", "box"], ["status", "box"], ["commit", "box"], ["status", "box"]]);
  ui.done();
});

test("a conflicted file in the list: the press does nothing, whatever else is staged", async () => {
  const ui = await boot({ "/A": { "a.js": "UU", "b.js": "M " } });
  ui.press(); await settle();
  assert.equal(commits().length, 0); assert.equal(ui.committing(), false);
  ui.done();
});

test("the focus moves to another folder before the panel has caught up, while the press's read is in flight: no commit", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": "M " } });
  await ui.go("/B"); await ui.go("/A"); ui.type("msg"); // both folders' roots are known
  world.hold.add("status"); ui.press(); await settle();
  world.cwd = "/B"; // no refresh yet: the panel still shows A
  world.hold.clear(); release("status"); await settle();
  assert.equal(commits().length, 0);
  ui.done();
});

test("pressing twice commits once", async () => {
  const ui = await boot(two());
  world.hold.add("status"); ui.press(); ui.press(); await settle();
  world.hold.clear(); release("status"); await settle();
  assert.deepEqual(world.log.map((l) => l.cmd), ["status", "commit", "status"], "the second press started nothing");
  ui.done();
});

test("a press clears the note left by something earlier", async () => {
  const ui = await boot(two());
  world.fail.add("commit"); ui.press(); await settle(); assert.match(ui.c.note, /Commit failed/);
  world.fail.clear(); world.hold.add("status"); ui.press(); await settle();
  assert.equal(ui.c.note, null);
  ui.done();
});

test("a merge with nothing staged still commits", async () => {
  const ui = await boot({ "/A": { "a.js": " M" } }, { merging: true });
  ui.press(); await settle();
  assert.deepEqual(commits().map((l) => [l.files, l.merge]), [[[], true]]);
  ui.done();
});

test("nothing staged, or no message: the press does nothing", async () => {
  const ui = await boot({ "/A": { "a.js": " M" } });
  ui.press(); await settle();
  ui.type(""); world.repos["/A"]["a.js"] = "M "; ui.refresh(); await settle();
  ui.press(); await settle();
  assert.equal(commits().length, 0); assert.equal(ui.c.note, null);
  ui.done();
});

test("a commit git refuses keeps the message and what's staged, and says why", async () => {
  const ui = await boot(two());
  world.fail.add("commit"); ui.press(); await settle();
  assert.equal(commits().length, 0);
  assert.equal(ui.c.note, "Commit failed: 1Password: agent returned an error");
  assert.equal(ui.c.message, "msg"); assert.equal(ui.c.input.value(), "msg");
  assert.equal(world.repos["/A"]["b.js"], "M ");
  ui.done();
});

// While git commit itself runs (a signing prompt can hold it for seconds).
test("the folder watch fires while git commit runs: no read spans the commit", async () => {
  const ui = await boot(two());
  world.hold.add("commit"); ui.press(); await settle();
  const reads = ui.reads(); fire("/A", ["/A/a.js"]); await settle();
  assert.equal(ui.reads(), reads, "no read starts until the commit is over");
  release("commit"); await settle();
  assert.deepEqual(ui.c.files.map((f) => f.path), ["a.js"], "b.js is committed and gone from the list");
  ui.done();
});

test("a stage click and a second press while git commit runs do nothing", async () => {
  const ui = await boot(two());
  world.hold.add("commit"); ui.press(); await settle();
  ui.stage(["a.js"]); ui.press(); await settle();
  release("commit"); await settle();
  assert.deepEqual(world.log.map((l) => l.cmd), ["status", "commit", "status"]);
  assert.equal(world.repos["/A"]["a.js"], " M"); assert.equal(ui.c.note, null, "and say nothing");
  ui.done();
});

test("Phil left the folder while git commit ran: the other folder's box and note are left alone", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": " M" } });
  world.hold.add("commit"); world.fail.add("commit"); ui.press(); await settle();
  await ui.go("/B"); ui.type("other");
  release("commit"); await settle();
  assert.equal(ui.c.input.value(), "other"); assert.equal(ui.c.note, null, "A's failure isn't shown in B");
  ui.done();
});

test("Phil left the folder while git commit ran, and it went through: its message isn't kept as a draft", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": " M" } });
  world.hold.add("commit"); ui.press(); await settle();
  await ui.go("/B"); ui.type("other");
  release("commit"); await settle();
  assert.equal(commits().length, 1); assert.equal(ui.c.input.value(), "other");
  await ui.go("/A");
  assert.equal(ui.c.input.value(), "");
  ui.done();
});

test("two quick stage clicks, then a press: the writes run one at a time and one commit takes both", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M ", "c.js": " M" } });
  world.hold.add("write"); ui.stage(["a.js"]); ui.stage(["c.js"]); ui.press(); await settle();
  release("write"); await settle(); release("write"); await settle();
  assert.equal(ui.c.note, null, "the second write waited for the first: no index.lock refusal");
  assert.deepEqual(commits().map((l) => l.files), [["a.js", "b.js", "c.js"]]);
  ui.done();
});

test("the folder stops being a repository before the press is read: refused with that reason, not left waiting", async () => {
  const ui = await boot(two());
  delete world.repos["/A"]; ui.press(); await settle();
  assert.equal(commits().length, 0); assert.equal(ui.committing(), false);
  assert.match(ui.c.note, /Not committed: this folder is no longer a git repository/);
  ui.done({ readFailed: true });
});

// The message is the one in the box at the press (dotfiles#65 follow-up A1).
test("text typed while the commit waits is not committed, and stays in the box", async () => {
  const ui = await boot(two()); ui.type("fix the thing");
  world.hold.add("status"); ui.press(); await settle();
  ui.type("fix the thing\n\nand the next idea");
  world.hold.clear(); release("status"); await settle();
  assert.deepEqual(commits().map((l) => l.message), ["fix the thing"]);
  assert.equal(ui.c.message, "and the next idea"); assert.equal(ui.c.input.value(), "and the next idea");
  ui.done();
});

test("text typed while git commit itself runs stays too", async () => {
  const ui = await boot(two()); ui.type("fix the thing");
  world.hold.add("commit"); ui.press(); await settle();
  ui.type("something else entirely"); const sets = ui.c.input.sets;
  release("commit"); await settle();
  assert.deepEqual(commits().map((l) => l.message), ["fix the thing"]);
  assert.equal(ui.c.input.value(), "something else entirely");
  assert.equal(ui.c.input.sets, sets, "a box left whole isn't rewritten under Phil's typing");
  ui.done();
});

test("the box emptied while the commit waits: the press still stands, with its message", async () => {
  const ui = await boot(two()); ui.type("fix the thing");
  world.hold.add("status"); ui.press(); await settle();
  ui.type("");
  world.hold.clear(); release("status"); await settle();
  assert.deepEqual(commits().map((l) => l.message), ["fix the thing"]);
  assert.equal(ui.c.input.value(), "");
  ui.done();
});

test("a refused commit leaves the box as it is now, typed text included", async () => {
  const ui = await boot(two()); ui.type("fix the thing");
  world.fail.add("commit"); ui.press(); ui.type("fix the thing, better"); await settle();
  assert.equal(commits().length, 0);
  assert.equal(ui.c.input.value(), "fix the thing, better");
  ui.done();
});

test("Phil left the folder while git commit ran: its draft keeps only what he typed after the press", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": " M" } }); ui.type("fix the thing");
  world.hold.add("commit"); ui.press(); await settle();
  ui.type("fix the thing\nnext");
  await ui.go("/B"); assert.equal(ui.c.input.value(), "");
  release("commit"); await settle();
  assert.deepEqual(commits().map((l) => [l.cwd, l.message]), [["/A", "fix the thing"]]);
  assert.equal(ui.c.input.value(), "", "the other folder's box is untouched");
  await ui.go("/A");
  assert.equal(ui.c.input.value(), "next");
  ui.done();
});

test("Phil left the folder while git commit ran, having typed nothing: no stale draft comes back", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": " M" } }); ui.type("fix the thing");
  world.hold.add("commit"); ui.press(); await settle();
  await ui.go("/B"); release("commit"); await settle(); await ui.go("/A");
  assert.equal(ui.c.input.value(), "");
  ui.done();
});

test("a merge that ended while the commit waited: its message isn't used for an ordinary commit", async () => {
  const ui = await boot(two(), { merging: true });
  world.hold.add("status"); ui.press(); await settle();
  world.merging["/A"] = false; // git merge --quit elsewhere: the index is as it was, the merge is gone
  world.hold.clear(); release("status"); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /what's staged changed/);
  ui.done();
});

test("Phil moved to another folder just as git commit finished: the committed message doesn't come back as a draft", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": " M" } });
  await ui.go("/B"); await ui.go("/A"); ui.type("fix the thing"); // both folders' roots are known
  world.hold.add("commit"); ui.press(); await settle();
  world.cwd = "/B"; // moved; the panel catches up in the refresh that ends the commit
  release("commit"); await settle(); await ui.go("/B"); await ui.go("/A");
  assert.equal(commits().length, 1);
  assert.equal(ui.c.input.value(), "");
  ui.done();
});

test("Phil left the folder and came back while git commit ran: the committed message is cleared from the box", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": " M" } }); ui.type("fix the thing");
  world.hold.add("commit"); ui.press(); await settle();
  await ui.go("/B"); await ui.go("/A");
  assert.equal(ui.c.input.value(), "fix the thing", "back, and the commit still runs");
  ui.type("fix the thing\nnext");
  release("commit"); await settle();
  assert.equal(commits().length, 1);
  assert.equal(ui.c.input.value(), "next"); assert.equal(ui.c.message, "next");
  await ui.go("/B"); await ui.go("/A");
  assert.equal(ui.c.input.value(), "next");
  ui.done();
});

test("a merge that started while the commit waited: refused, not committed as a merge", async () => {
  const ui = await boot(two());
  world.hold.add("status"); ui.press(); await settle();
  world.merging["/A"] = true;
  world.hold.clear(); release("status"); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /what's staged changed/);
  ui.done();
});

test("a merge commit with git's own message: text typed on during the wait is still there after the merge is over", async () => {
  reset(two()); world.merging["/A"] = true; world.mergeMsg["/A"] = "Merge branch 'x'\n# a comment\n";
  const ui = await boot(null, { message: null }); // the empty box is offered git's message
  assert.equal(ui.c.input.value(), "Merge branch 'x'");
  world.hold.add("status"); ui.press(); await settle();
  ui.type("Merge branch 'x'\nnext");
  world.hold.clear(); release("status"); await settle();
  assert.deepEqual(commits().map((l) => [l.message, l.merge]), [["Merge branch 'x'", true]]);
  assert.equal(ui.c.input.value(), "next");
  ui.done();
});

test("a key pressed just as the commit ends, before the box has told the view: it isn't overwritten", async () => {
  const ui = await boot(two()); ui.type("fix the thing");
  world.hold.add("commit"); ui.press(); await settle();
  ui.type("fix the thing\nnext"); ui.c.input.set_value("fix the thing\nnext!"); // no change event yet for the "!"
  release("commit"); await settle();
  assert.equal(ui.c.input.value(), "next!"); assert.equal(ui.c.message, "next!");
  ui.done();
});

test("a second press while the first still waits is ignored, even with the message edited: the first press's message is committed", async () => {
  const ui = await boot(two()); ui.type("one");
  world.hold.add("status"); ui.press(); await settle();
  ui.type("two"); ui.press(); await settle();
  world.hold.clear(); release("status"); await settle();
  assert.deepEqual(commits().map((l) => l.message), ["one"]);
  assert.equal(ui.c.input.value(), "two"); assert.equal(ui.c.note, null);
  ui.done();
});

test("git refuses the commit after Phil left the folder and came back: the reason is shown", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/B": { "z.js": " M" } });
  world.hold.add("commit"); world.fail.add("commit"); ui.press(); await settle();
  await ui.go("/B"); await ui.go("/A");
  release("commit"); await settle();
  assert.match(ui.c.note, /^Commit failed: 1Password/); assert.equal(ui.c.input.value(), "msg");
  ui.done();
});

test("the committed message is the box's own text at the press, trimmed, even if the box hasn't told the view of the last key", async () => {
  const ui = await boot(two()); ui.type("  fix the thin");
  ui.c.input.set_value("  fix the thing \n"); // no change event yet for the last keys
  ui.press(); await settle();
  assert.deepEqual(commits().map((l) => l.message), ["fix the thing"]);
  assert.equal(ui.c.input.value(), "");
  ui.done();
});

// More changed files than the tree draws (dotfiles#65 follow-up A3): only rows are capped.
const many = (n, xy = "M ") => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${String(i).padStart(4, "0")}.js`, xy]));
const rowsOf = (n) => n.files.length + [...n.dirs.values()].reduce((sum, d) => sum + rowsOf(d), 0);

test("1,500 staged files: 1,000 rows, and the count the button shows is the 1,500 the commit takes", async () => {
  const ui = await boot({ "/A": many(1500) });
  assert.equal(rowsOf(ui.c.tree), 1000); assert.equal(ui.c.limited, true); assert.equal(ui.c.files.length, 1500);
  assert.equal(ui.c.commitInputs().staged, 1500);
  ui.press(); await settle();
  assert.deepEqual(commits().map((l) => l.files.length), [1500]);
  ui.done();
});

test("a file past the 1,000th staged in a terminal while the commit waits: refused, as for one with a row", async () => {
  const ui = await boot({ "/A": { ...many(1500), "f1200.js": " M" } });
  world.hold.add("status"); ui.press(); await settle();
  world.repos["/A"]["f1200.js"] = "M ";
  fire("/A", ["/A/.git/index"]); await settle();
  world.hold.clear(); while (world.held.status.length) { release("status"); await settle(); }
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /what's staged changed/);
  ui.done();
});

test("Stage all with files past the 1,000th, then a press during the write: every tick is predicted, and one commit takes them all", async () => {
  const ui = await boot({ "/A": many(1500, " M") });
  world.hold.add("write"); ui.rt.call((cx) => ui.c.stageAll(cx)); await settle();
  assert.equal(ui.c.commitInputs().staged, 1500, "ticked, rows or not");
  ui.press(); await settle(); release("write"); await settle();
  assert.deepEqual(commits().map((l) => l.files.length), [1500]); assert.equal(ui.c.note, null);
  ui.done();
});

test("a conflicted file past the 1,000th is still listed with the conflicts, and holds the commit back", async () => {
  const ui = await boot({ "/A": { ...many(1500), "f1400.js": "UU" } });
  assert.deepEqual(ui.c.conflictsUnder(""), ["f1400.js"]);
  ui.press(); await settle();
  assert.equal(commits().length, 0); assert.equal(ui.committing(), false);
  ui.done();
});

test("exactly 1,000 files all get a row and nothing is said; one more and the notice shows", async () => {
  let ui = await boot({ "/A": many(1000) });
  assert.equal(rowsOf(ui.c.tree), 1000); assert.equal(ui.c.limited, false); ui.done();
  ui = await boot({ "/A": many(1001) });
  assert.equal(rowsOf(ui.c.tree), 1000); assert.equal(ui.c.limited, true); ui.done();
  ui = await boot({ "/A": { ...many(1001), "f0500.js": "UU" } }); // a conflict has its own group, not one of the 1,000 rows
  assert.equal(rowsOf(ui.c.tree), 1000); assert.equal(ui.c.files.length, 1001); assert.equal(ui.c.limited, false);
  ui.done();
});

// (How quick the lookups are is for the pure tests: optimistic.test.js, stagelog.test.js.)
test("Stage all with a conflict among 2,000 files names every other file, past the 1,000th too", async () => {
  const ui = await boot({ "/A": { ...many(2000, " M"), "f0003.js": "UU" } });
  ui.rt.call((cx) => ui.c.stageAll(cx)); await settle();
  const add = world.log.find((l) => l.cmd === "add");
  assert.equal(add.paths.length, 1999); assert.equal(add.paths.includes("f1999.js"), true); assert.equal(add.paths.includes("f0003.js"), false);
  assert.equal(ui.c.commitInputs().staged, 1999);
  ui.done();
});

test("the rows drawn: a folder sharing its row is keyed by the whole shared path, which is what its box and its write use", async () => {
  const ui = await boot({ "/A": { "a/b/x.js": "M ", "a/b/y.js": " M", "c/z.js": " M" } });
  ui.c.order = []; ui.c.dirStates = new Map();
  ui.c.rows(ui.c.tree, "", 0, null, [], {}, false);
  assert.deepEqual(ui.c.order.map((r) => r.path), ["a/b", "a/b/x.js", "a/b/y.js", "c", "c/z.js"]);
  assert.deepEqual([...ui.c.dirStates], [["a/b", "partial"], ["c", "unstaged"]]);
  ui.rt.call((cx) => ui.c.toggleRow({ path: "a/b", dir: true }, cx)); await settle();
  assert.deepEqual(world.log.find((l) => l.cmd === "add").paths, ["a/b"]);
  ui.done();
});

test("a folder's box counts its files past the 1,000th: ticked only when all of them are staged", async () => {
  const ui = await boot({ "/A": { ...Object.fromEntries(Object.entries(many(1500)).map(([p, xy]) => [`src/${p}`, xy])), "src/f1300.js": " M" } });
  assert.equal(ui.c.tree.dirs.get("src").stage, "partial");
  ui.done();
});

test("the press's read fails while the focus has moved to a folder not looked up yet: the reason is still that git couldn't be read", async () => {
  const ui = await boot(two());
  world.hold.add("top"); ui.press(); await settle(); // the read begun at the press, held at its first step
  world.cwd = "/not-looked-up-yet"; world.fail.add("status");
  world.hold.clear(); release("top"); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /Not committed: git couldn't be read/);
  ui.done({ readFailed: true });
});

// (Both orders refuse when the older read lands: the press's own refresh stopped at the unknown
// root. Kept for the second order, where the root is known again by the time the note is written.)
test("a press during a folder lookup with an older read still running: the lookup is the reason, whichever lands first", async () => {
  for (const first of ["root", "status"]) {
    const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, [`/looked-up-${first}`]: { "c.js": "M " } });
    world.hold.add("status"); ui.refresh(); await settle(); // a read from before the press, in flight
    world.hold.add("root"); world.cwd = `/looked-up-${first}`;
    ui.press(); await settle(); // no read can start: the folder in focus has no root yet
    assert.equal(ui.committing(), true, "it waits for the read already running");
    if (first === "root") { release("root"); await settle(); world.cwd = "/A"; release("status"); await settle(); }
    else { release("status"); await settle(); }
    assert.equal(commits().length, 0);
    assert.equal(ui.c.note, "Not committed: git wasn't read, because the folder in focus was being looked up. Try again.", first);
    world.hold.clear(); while (world.held.root.length) release("root"); while (world.held.status.length) release("status"); await settle();
    ui.done();
  }
});

test("a press during a lookup that lands in the same repo, then a read begun after it fails: git couldn't be read is the reason", async () => {
  const ui = await boot(two());
  world.hold.add("status"); ui.refresh(); await settle(); // an older read, in flight
  world.hold.add("root"); world.inside["/A/sub"] = "/A"; world.cwd = "/A/sub"; // cd into a subfolder: not looked up yet
  ui.press(); await settle();
  release("root"); await settle(); // the same repo, so the same folder to the panel
  fire("/A", ["/A/a.js"]); await settle(); // asks for one more read once the older one lands
  world.fail.add("status"); world.hold.clear(); release("status"); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /Not committed: git couldn't be read/);
  ui.done({ readFailed: true });
});

test("the focus moves to a folder not looked up yet after the press, and no read can start: the lookup is the reason then too", async () => {
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/looked-up-later": { "c.js": "M " } });
  world.hold.add("status"); ui.refresh(); await settle(); // an older read, in flight
  ui.press(); await settle(); // the root is known: it waits for a read begun after the older one
  world.hold.add("root"); world.cwd = "/looked-up-later"; // (its lookup stays held for good: no other test may use this folder)
  release("status"); await settle(); // the older read lands; the next can't start
  assert.equal(commits().length, 0);
  assert.equal(ui.c.note, "Not committed: git wasn't read, because the folder in focus was being looked up. Try again.");
  ui.done();
});

// A viewer hunk stage says when it starts (dotfiles#65 follow-up A4).
test("a viewer hunk being applied: its file's box doesn't move, and a press waits for it to end", async () => {
  const ui = await boot({ "/A": { "a.js": "MM", "b.js": "M " } });
  ui.hear([viewer({ paths: ["a.js"], stage: true, op: "h1", tick: false })], []); await settle();
  assert.equal(ui.c.files.find((f) => f.path === "a.js").stage, "partial");
  ui.press(); await settle();
  assert.equal(commits().length, 0, "git apply --cached is still running"); assert.equal(ui.committing(), true);
  const reads = ui.reads();
  ui.hear([], [viewer({ paths: ["a.js"], op: "h1", ok: true })]); await settle();
  assert.equal(ui.reads() > reads, true, "git is read again after the hunk landed");
  assert.deepEqual(commits().map((l) => l.files), [["a.js", "b.js"]]);
  ui.done();
});

test("a viewer hunk that makes an unstaged file part-staged while a press waits: refused, it isn't what Phil saw", async () => {
  const ui = await boot(two());
  ui.hear([viewer({ paths: ["a.js"], stage: true, op: "h1", tick: false })], []); await settle();
  ui.press(); await settle();
  world.repos["/A"]["a.js"] = "MM";
  ui.hear([], [viewer({ paths: ["a.js"], op: "h1", ok: true })]); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /what's staged changed/);
  ui.done();
});

test("a viewer hunk that fails while a press waits: the commit runs on what git has (the viewer shows the failure)", async () => {
  const ui = await boot({ "/A": { "a.js": "MM", "b.js": "M " } });
  ui.hear([viewer({ paths: ["a.js"], stage: true, op: "h1", tick: false })], []); await settle();
  ui.press(); await settle();
  ui.hear([], [viewer({ paths: ["a.js"], op: "h1", ok: false, error: "Stage failed: patch does not apply" })]); await settle();
  assert.deepEqual(commits().map((l) => l.files), [["a.js", "b.js"]]);
  ui.done();
});

test("a viewer hunk that never reports back (the pane was closed mid-write): the press stops waiting once the write is 10 s old", async () => {
  const ui = await boot({ "/A": { "a.js": "MM", "b.js": "M " } });
  ui.hear([viewer({ paths: ["a.js"], stage: true, op: "h1", tick: false })], []); await settle();
  ui.press(); await settle();
  ui.refresh(); await settle();
  assert.equal(commits().length, 0, "a refresh before then changes nothing");
  ui.c.ledger = { ...ui.c.ledger, ops: ui.c.ledger.ops.map((o) => ({ ...o, t: o.t - 11000 })) }; // 11 s later
  ui.refresh(); await settle(); // the 10 s timer's refresh
  assert.deepEqual(commits().map((l) => l.files), [["a.js", "b.js"]]);
  ui.done();
});

// The folder watch: a watch that is refused, against a reload that throws (dotfiles#65 follow-up A5).
test("a reload that throws after a folder change is shown, and the watch keeps going", async () => {
  const ui = await boot(two());
  const refresh = ui.c.refresh; let thrown = 0;
  ui.c.refresh = () => { thrown++; throw new Error("cx is no longer valid"); };
  fire("/A", ["/A/a.js"]); await settle();
  assert.equal(thrown, 1);
  assert.equal(ui.c.note, "Couldn't reload after a change: cx is no longer valid");
  ui.c.refresh = refresh; world.repos["/A"]["c.js"] = "??";
  fire("/A", ["/A/c.js"]); await settle();
  assert.deepEqual(ui.c.files.map((f) => f.path), ["a.js", "b.js", "c.js"], "the next change still reloads");
  ui.done();
});

test("a watch herdr takes back (reclaimed, the shared pool full) says nothing, and is started again by the next refresh", async () => {
  const ui = await boot(two());
  assert.equal(world.watchers.length, 1);
  world.watchers[0].fail(new Error("too many watched folders")); await settle();
  assert.equal(ui.c.note, null); assert.equal(ui.c.watched, null);
  ui.refresh(); await settle();
  assert.deepEqual(world.watchers.map((w) => w.path), ["/A", "/A"]);
  ui.done();
});
