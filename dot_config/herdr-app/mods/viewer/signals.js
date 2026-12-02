// Kept identical in mods/changes-view and mods/viewer (mods cannot import across folders).
// Pure helpers for the signals the two mods send each other through shared values:
//   "git.stage"   a write is about to run: { root, on, paths, stage, op, tick?, src, n } (the sidebar ticks
//                 now; tick: false, a hunk: it ticks nothing, but lets nothing commit until the end);
//   "git.changed" a write finished:        { root, on, paths?, op?, ok?, error?, src, n } (error: the
//                 note to show, so a write that failed in one mod shows in the other too).
// Each value is a JSON string (shared values are compared by value) holding the last KEEP signals,
// not just the last one: two writes ending in one frame (the viewer's failure, then the sidebar's
// own) must both be heard. n counts up per key; a reader takes those after the last n it saw, and
// skips its own (src: which copy sent it). Each carries its repo, so only views of that repo (on
// that machine) react.
export const KEEP = 8;

const valid = (s) => Boolean(s) && typeof s === "object" && typeof s.root === "string" && typeof s.n === "number";

// The signals a value holds, oldest first; none for anything else (the old forms, junk).
export function history(raw) {
  if (typeof raw !== "string") return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter(valid) : []; } catch { return []; }
}

// The value after one more signal (`raw` is the key's current value).
export function signal(raw, body) {
  const past = history(raw), n = Math.max(Date.now(), (past.at(-1)?.n ?? 0) + 1);
  return JSON.stringify([...past, { ...body, on: body.on ?? null, n }].slice(-KEEP));
}

// The newest n in a value (0 for none): what a reader starting up has already "seen".
export const latest = (raw) => history(raw).at(-1)?.n ?? 0;

// The signals after `seen`, less this copy's own (`self`), and the new `seen`.
export function since(raw, seen, self) {
  const fresh = history(raw).filter((s) => s.n > seen);
  return { items: fresh.filter((s) => s.src === undefined || s.src !== self), seen: fresh.at(-1)?.n ?? seen };
}

export const sameRepo = (s, root, on) => Boolean(s) && s.root === root && (s.on ?? null) === (on ?? null);

// Whether a write given `paths` (files, folders or ".") reaches the file `rel`.
export const covers = (paths, rel) => Array.isArray(paths) && paths.some((q) => q === "." || rel === q || rel.startsWith(q + "/"));

// A failed git write as one short line for a note. A held index.lock is named, briefly (the viewer
// header has room for about 40 characters): usually lazygit or an agent writing at that moment,
// but a crashed git leaves it behind, and then only removing it helps. Otherwise git's last
// error line, as `git apply` ends with it.
export function gitError(e) {
  const text = String(e ?? "").replace(/^Error: /, "").trim();
  if (/index\.lock'?: File exists/.test(text)) return "index.lock held (git busy?) · try again";
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const errors = lines.filter((l) => /^(fatal|error):/.test(l));
  return (errors.at(-1) ?? lines[0] ?? "unknown error").replace(/^(fatal|error): /, "");
}
