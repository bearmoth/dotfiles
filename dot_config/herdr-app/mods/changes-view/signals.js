// Kept identical in mods/changes-view and mods/viewer (mods cannot import across folders).
// Pure helpers for the signals the two mods send each other through shared values:
//   "git.stage"   a write is about to run: { root, on, paths, stage, n } (the sidebar ticks now);
//   "git.changed" a write finished:        { root, on, n, paths?, op?, ok?, error? }.
// Both are JSON strings: shared values are compared by value, and each carries its repo, so only
// views of that repo (on that machine) react.

let count = 0;
// n is unique per signal, so two writes in a row are two different values.
export const signal = (body) => JSON.stringify({ ...body, on: body.on ?? null, n: Date.now() + (++count % 1000) / 1000 });

// The signal's body, or null for anything else (the old number form, junk, no repo).
export function decode(raw) {
  if (typeof raw !== "string") return null;
  try { const s = JSON.parse(raw); return s && typeof s === "object" && typeof s.root === "string" ? s : null; } catch { return null; }
}

export const sameRepo = (s, root, on) => Boolean(s) && s.root === root && (s.on ?? null) === (on ?? null);

// Whether a write given `paths` (files, folders or ".") reaches the file `rel`.
export const covers = (paths, rel) => Array.isArray(paths) && paths.some((q) => q === "." || rel === q || rel.startsWith(q + "/"));
