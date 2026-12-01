// The files kept identical in mods/changes-view and mods/viewer. changes-view's suite checks them
// too; this catches drift when only the viewer's tests are run (stagelog.test.js covers stagelog.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const url = (p) => new URL(p, import.meta.url);
for (const f of ["signals.js", "staging.js", "watch.js"]) test(`${f} is identical to changes-view's copy`, () => {
  assert.equal(readFileSync(url(`./${f}`), "utf8"), readFileSync(url(`../changes-view/${f}`), "utf8"));
});
