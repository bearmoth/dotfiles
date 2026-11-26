// Kept identical in mods/changes-view and mods/viewer. A small rolling log of stage actions, for
// working out what a stage button really did. Pure: herdr's exec/readTextFile/writeTextFile are
// passed in, so `node --test` covers it. The sidebar has its file to itself, but every viewer pane
// writes the viewer's, so a write that loses that race reads the file again and retries.
// Capped by bytes, not lines: readTextFile reads at most 1 MiB, and a log it can't read back whole
// could never be written again (writeTextFile's `expected` would never match).
export const KEEP_MS = 6 * 3600 * 1000, MAX_BYTES = 256 * 1024, MAX_ENTRY = 8 * 1024, SHOW = 40;

// UTF-8 bytes in a string (herdr's runtime has no Buffer or TextEncoder).
export function bytes(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i), d = s.charCodeAt(i + 1);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && d >= 0xdc00 && d < 0xe000) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

// Lists and maps cut to n items (a last "… N more" says how many went), long strings cut short.
// The entry's own fields are all kept: only what they hold shrinks.
function shrink(v, n, top = false) {
  if (typeof v === "string") return v.length > 300 ? v.slice(0, 300) + "…" : v;
  if (Array.isArray(v)) { const out = v.slice(0, n).map((x) => shrink(x, n)); if (v.length > n) out.push(`… ${v.length - n} more`); return out; }
  if (v && typeof v === "object") {
    const all = Object.entries(v), kept = top ? all : all.slice(0, n), out = Object.fromEntries(kept.map(([k, x]) => [k, shrink(x, n)]));
    if (all.length > kept.length) out["…"] = `${all.length - kept.length} more`;
    return out;
  }
  return v;
}

// One entry as a JSON line of at most `max` bytes (paths and file lists in a big repo can be long).
// At worst only its plain fields (time, who, action, op, codes) are kept.
export function fit(entry, max = MAX_ENTRY) {
  let line = JSON.stringify(entry);
  for (let n = SHOW; bytes(line) > max && n >= 1; n = Math.floor(n / 2)) line = JSON.stringify({ ...shrink(entry, n, true), cut: true });
  if (bytes(line) > max) line = JSON.stringify({ ...Object.fromEntries(Object.entries(entry).filter(([, v]) => v === null || typeof v !== "object").map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 200) : v])), cut: true });
  return line;
}

// The log with one more entry (or none: only prune), minus anything older than KEEP_MS or junk,
// then the oldest whole entries until it fits in MAX_BYTES.
export function append(text, entry, now = Date.now()) {
  const keep = (text || "").split("\n").filter((l) => { try { return now - JSON.parse(l).t <= KEEP_MS; } catch { return false; } });
  if (entry) keep.push(fit(entry));
  let from = keep.length, size = 0;
  while (from > 0 && size + bytes(keep[from - 1]) + 1 <= MAX_BYTES) size += bytes(keep[--from]) + 1;
  return from < keep.length ? keep.slice(from).join("\n") + "\n" : "";
}

// Write the log with `entry` added (null: just prune). A write that lost a race re-reads and tries
// again; a file that can't be read back (unreadable, or past 1 MiB) is removed and started afresh,
// so logging never stalls. A log with nothing left in it is removed.
async function save({ exec, readTextFile, writeTextFile, now }, file, entry) {
  for (let i = 0; i < 3; i++) {
    let cur;
    try { cur = await readTextFile(file); } catch { break; }
    const next = append(cur ?? "", entry, now());
    if (next === (cur ?? "")) return;
    if (!next) break;
    try { await writeTextFile(file, next, cur); return; } catch {}
  }
  await exec("rm", ["-f", "--", file]);
  const next = append("", entry, now());
  if (next) await writeTextFile(file, next, null);
}

export function makeTracer({ exec, readTextFile, writeTextFile, now = Date.now }, file) {
  const io = { exec, readTextFile, writeTextFile, now };
  let chain = Promise.resolve();
  const queue = (job) => { chain = chain.then(job).catch(() => {}); };
  // Records the action, then (without holding anything up) what git says is staged afterwards.
  function trace(entry, cwd, on) {
    queue(async () => {
      let staged = null;
      try {
        const r = await exec("git", ["--no-optional-locks", "diff", "--cached", "--name-only"], { cwd, on });
        if (r.code === 0) { const all = r.stdout.split("\n").filter(Boolean); staged = { count: all.length, files: all.slice(0, SHOW) }; }
      } catch {}
      await save(io, file, { t: now(), ...entry, stagedAfter: staged });
    });
  }
  // Drop what's past the window now, not only when the next entry is written (call once, at start).
  trace.prune = () => queue(() => save(io, file, null));
  return trace;
}
