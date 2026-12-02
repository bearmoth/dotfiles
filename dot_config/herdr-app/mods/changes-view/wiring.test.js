// The commit wiring in main.js, driven in node with herdr and gpui faked (testing/). commitbox.js
// and optimistic.js hold the decisions and have their own tests; this checks that main.js feeds
// them the right facts at the right moments: what a press records, which read confirms it, what
// runs when. Limits: no rendering, no real git or timing, no focus. See testing/herdr.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const stub = (f) => new URL(`./testing/${f}`, import.meta.url).href;
const stubs = { herdr: stub("herdr.js"), "gpui-kit": stub("gpui.js"), "gpui-base": stub("gpui.js") };
registerHooks({ resolve: (spec, context, next) => (stubs[spec] ? { url: stubs[spec], shortCircuit: true } : next(spec, context)) });
const { default: Changes } = await import("./main.js");
const { world, reset, release, commits } = await import("./testing/herdr.js");
const { runtime } = await import("./testing/gpui.js");

const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };
// A sidebar showing folder /A (or the first repo), loaded, with "msg" typed in the box.
async function boot(repos, { merging } = {}) {
  reset(repos); if (merging) world.merging[world.cwd] = true;
  const rt = runtime(), c = new Changes();
  c.dirStates = new Map(); // render fills this; nothing renders here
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
    button: () => (c.busy || c.queuedHere() ? "Committing…" : "Commit"),
    done() { assert.deepEqual(rt.errors.map(String), [], "no error in a spawned task"); },
  };
  ui.type("msg");
  world.log.length = 0;
  return ui;
}
const viewer = (extra) => ({ root: "/A", on: null, src: "viewer", n: Date.now(), ...extra });
const two = () => ({ "/A": { "a.js": " M", "b.js": "M " } });

test("a press commits what's staged, with the message, after a read begun at the press", async () => {
  const ui = await boot(two());
  ui.press(); assert.equal(commits().length, 0, "never on the press itself"); assert.equal(ui.button(), "Committing…");
  await settle();
  assert.deepEqual(world.log.map((l) => l.cmd), ["status", "commit", "status"]);
  assert.deepEqual(commits(), [{ cmd: "commit", cwd: "/A", message: "msg", files: ["b.js"], merge: false, ok: true }]);
  assert.equal(ui.c.message, ""); assert.equal(ui.c.input.value(), ""); assert.equal(ui.c.note, null);
  ui.done();
});

test("the read after the press fails: nothing is committed on what the boxes showed", async () => {
  const ui = await boot(two());
  world.fail.add("status"); ui.press(); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /Not committed: git couldn't be read/);
  assert.equal(ui.c.message, "msg"); assert.equal(ui.button(), "Commit");
  ui.done();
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
  assert.equal(commits().length, 0, "the tick is only a prediction"); assert.equal(ui.button(), "Committing…");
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

test("a viewer write ends late in the read, after status has answered: still thrown away", async () => {
  const ui = await boot({ "/A": { "a.js": "MM", "b.js": "M " } });
  world.hold.add("merge"); ui.press(); await settle();
  world.repos["/A"]["a.js"] = "M "; // the hunk staged the rest of a.js: status already read it as part-staged
  ui.hear([], [viewer({ paths: ["a.js"] })]); await settle();
  world.hold.clear(); while (world.held.merge.length) { release("merge"); await settle(); }
  assert.equal(commits().length, 0, "not on the read that predates the hunk");
  assert.match(ui.c.note, /what's staged changed/);
  ui.done();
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
  const ui = await boot({ "/A": { "a.js": " M", "b.js": "M " }, "/C": { "c.js": "M " } });
  world.hold.add("root"); world.cwd = "/C"; // moved, and the panel hasn't caught up
  ui.press(); await settle();
  assert.equal(commits().length, 0);
  assert.match(ui.c.note, /^Not committed: /); assert.equal(ui.button(), "Commit");
  ui.done();
});

test("pressing twice commits once", async () => {
  const ui = await boot(two());
  world.hold.add("status"); ui.press(); ui.press(); await settle();
  world.hold.clear(); release("status"); await settle();
  assert.equal(commits().length, 1);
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
