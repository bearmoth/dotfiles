// A fake `herdr` for wiring.test.js (here and in mods/viewer): just enough of the runtime to drive
// a mod's main.js in node.
// The app never loads it: a mod's entry is its main.js, and main.js doesn't import this.
// What it models, and what it doesn't:
// - git as one map per folder, path -> porcelain XY. `status` reads that map when it is CALLED and
//   can be held (a slow read in a big repo) or made to fail; `add` / `restore --staged` take an
//   index lock (a second write while one is held is refused, as git does) and can be held or made
//   to fail; `commit` can be held or made to fail, and takes each file's staged part;
// - folders: every key of world.repos is its own repo root; world.inside[folder] = root puts a
//   folder inside a repo (for the root lookup only); anything else is "not a repository";
// - shared values, and folder watches that a test fires by hand (fire).
// - a remote machine only as a name: spaces()[0].machine (world.machine), logged as `on` with
//   each git call, so a test can check where a command was sent;
// - checking() is true by default, as under `herdr-app check`: init skips its command loop, the
//   focus timer and the stage log's pruning (a test can turn it off and send key commands);
// It does not model rendering, focus, real timing or git's own edge cases
// (a commit, for one, ignores the index lock a held write has taken; git would refuse it).
export const world = {};
const store = new Map();
export function reset(repos, cwd = Object.keys(repos)[0]) {
  store.clear();
  Object.assign(world, { cwd, repos, hold: new Set(), held: { status: [], write: [], root: [], top: [], merge: [], commit: [], apply: [] }, space: "space", props: null, panes: null, focused: null, ran: [], checking: true, waiting: [], machine: null, fail: new Set(), locks: {}, merging: {}, mergeMsg: {}, inside: {}, log: [], watchers: [] });
}
// Let the oldest held call of a kind answer: "status", "write" (add or unstage), "root" (the folder's
// root lookup), "top" and "merge" (the first and the last read of a refresh), "commit", "apply" (the
// viewer's hunk write).
export const release = (kind) => { const go = world.held[kind].shift(); if (!go) throw new Error(`nothing held: ${kind}`); go(); };
export const commits = () => world.log.filter((l) => l.cmd === "commit" && l.ok);
// The folder watch on `path` reports a batch of changed paths.
export const fire = (path, batch) => { const w = world.watchers.findLast((x) => x.path === path); if (!w) throw new Error(`not watched: ${path}`); w.fire(batch); };

export const shared = (k) => store.get(k), setShared = (k, v) => { store.set(k, v); };
export const spaces = () => [{ active: true, id: world.space, machine: world.machine, folder: world.cwd }];
// One terminal pane in one tab, unless a test sets world.panes / world.focused itself.
export const focused = () => world.focused ?? { pane: "p1", tab: "t1", cwd: world.cwd };
export const panes = () => world.panes ?? [{ pane: "p1", tab: "t1", cwd: world.cwd }];
export const props = () => world.props, settings = () => ({ font_size: 11 });
export const theme = () => ({});
// checking() is true unless a test sets world.checking = false, which also lets the mod's key
// command loop run: send(command) hands it the next one, as a key bound in keys.json would.
export const checking = () => world.checking;
export const nextCommand = () => new Promise((r) => { world.waiting.push(r); });
export const send = (command) => { const next = world.waiting.shift(); if (!next) throw new Error("no command loop is waiting"); next(command); };
// Commands the mod ran (herdr's run): kept in world.ran, not carried out. world.fail "run": it throws.
export const run = (name, args) => { if (world.fail.has("run")) throw new Error(`${name}: no such folder`); world.ran.push({ name, args }); };
// The only file there is to read: a merge's message (world.mergeMsg[folder]).
export const readTextFile = async (path) => (path.endsWith("/.git/MERGE_MSG") ? world.mergeMsg[path.slice(0, -"/.git/MERGE_MSG".length)] ?? null : null), writeTextFile = async () => {};
export function watchFolder(path) {
  let fire, fail; const p = new Promise((res, rej) => { fire = res; fail = rej; });
  p.cancel = () => fire([]); world.watchers.push({ path, fire, fail }); // fail(error): herdr takes the watch back
  return p;
}

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" }), no = (stderr = "", code = 1) => ({ code, stdout: "", stderr });
const lockErr = (cwd) => no(`fatal: Unable to create '${cwd}/.git/index.lock': File exists.\n\nAnother git process seems to be running in this repository`, 128);
const holdable = (kind, answer) => world.hold.has(kind) ? new Promise((r) => world.held[kind].push(() => r(answer()))) : answer();
const stagedOf = (repo) => Object.entries(repo).filter(([, xy]) => xy[0] !== " " && xy[0] !== "?").map(([p]) => p).sort();
function write(repo, verb, paths) {
  for (const p of paths.includes(".") ? Object.keys(repo) : paths.flatMap((q) => Object.keys(repo).filter((f) => f === q || f.startsWith(q + "/")))) {
    const [x, y] = repo[p];
    if (verb === "add") repo[p] = y === "D" ? "D " : repo[p] === "??" ? "A " : (y === " " ? x : y) + " ";
    else repo[p] = x === "A" ? "??" : " " + (y === " " ? x : y);
  }
}

export async function exec(cmd, args, opts = {}) {
  const { cwd } = opts, on = opts.on ?? null, a = args.filter((x, i) => args[i - 1] !== "-c" && x !== "-c" && x !== "--no-optional-locks");
  const repo = world.repos[cwd];
  // The viewer's hunk write: sh -c 'printf %s "$1" | git apply <flags> -'.
  if (cmd === "sh") return holdable("apply", () => {
    const good = !world.fail.has("apply");
    world.log.push({ cmd: "apply", cwd, on, script: args[1], ok: good });
    return good ? ok() : no("error: patch failed: a.js:1\nerror: a.js: patch does not apply", 1);
  });
  if (cmd !== "git") return ok();
  if (a[0] === "rev-parse" && a.includes("--show-toplevel")) {
    const both = a.includes("--absolute-git-dir");
    const gone = () => no("fatal: not a git repository", 128); // answered when released: the folder may have changed
    return both ? holdable("top", () => (world.repos[cwd] ? ok(`${cwd}\n${cwd}/.git\n`) : gone()))
      : holdable("root", () => (world.inside[cwd] ? ok(`${world.inside[cwd]}\n`) : world.repos[cwd] ? ok(`${cwd}\n`) : gone())); // alone: main.js's root lookup
  }
  if (a[0] === "rev-parse" && a.includes("MERGE_HEAD")) return holdable("merge", () => (world.merging[cwd] ? ok("m123\n") : no()));
  if (a[0] === "rev-parse" && a.includes("--git-path")) return world.mergeMsg[cwd] ? ok(`${cwd}/.git/MERGE_MSG\n`) : no();
  if (a[0] === "rev-parse") return ok("abc123\n");
  if (a[0] === "diff") return ok("");
  if (a[0] === "status") {
    const snap = Object.entries(repo).map(([p, xy]) => `${xy} ${p}`).join("\0") + "\0"; // the index is read now
    // The stage log's own reads (stagelog.js gives them a timeout): never held, failed or logged.
    // This goes when the stage log does (dotfiles#99).
    if (opts.timeout) return ok(snap);
    if (world.fail.has("status")) return no("fatal: boom", 128);
    world.log.push({ cmd: "status", cwd, on });
    return holdable("status", () => ok(snap));
  }
  if (a[0] === "add" || a[0] === "restore" || a[0] === "rm") {
    const verb = a[0] === "add" ? "add" : "unstage", paths = a.slice(a.indexOf("--") + 1).map((p) => p.replace(":(literal)", ""));
    if (world.locks[cwd]) { world.log.push({ cmd: verb, cwd, on, paths, ok: false }); return lockErr(cwd); }
    world.locks[cwd] = true;
    world.log.push({ cmd: `${verb} start`, cwd, on, paths });
    return holdable("write", () => {
      world.locks[cwd] = false;
      if (world.fail.has("write")) { world.log.push({ cmd: verb, cwd, on, paths, ok: false }); return lockErr(cwd); }
      write(repo, verb, paths); world.log.push({ cmd: verb, cwd, on, paths, ok: true });
      return ok();
    });
  }
  if (a[0] === "commit") {
    const message = a[a.indexOf("-m") + 1];
    return holdable("commit", () => {
      if (world.fail.has("commit")) { world.log.push({ cmd: "commit", cwd, on, message, ok: false }); return no("error: 1Password: agent returned an error\nfatal: failed to write commit object", 128); }
      const files = stagedOf(repo);
      world.log.push({ cmd: "commit", cwd, on, args: a, message, files, merge: Boolean(world.merging[cwd]), ok: true });
      for (const p of files) if (repo[p][1] === " ") delete repo[p]; else repo[p] = ` ${repo[p][1]}`; // a part-staged file keeps its unstaged part
      world.merging[cwd] = false;
      return ok();
    });
  }
  return ok();
}
