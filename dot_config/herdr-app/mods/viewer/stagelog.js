// Kept identical in mods/changes-view and mods/viewer. A small rolling log of stage actions, for
// working out what a stage button really did. Pure: herdr's exec/readTextFile/writeTextFile are
// passed in, so `node --test` covers it. Each mod writes its own file (no two writers share one).
export const KEEP_MS = 6 * 3600 * 1000, KEEP_LINES = 500, SHOW = 40;

// Text with one more entry, minus anything older than KEEP_MS or beyond the last KEEP_LINES.
export function append(text, entry, now = Date.now()) {
  const keep = (text || "").split("\n").filter((l) => { try { return now - JSON.parse(l).t <= KEEP_MS; } catch { return false; } });
  return [...keep, JSON.stringify(entry)].slice(-KEEP_LINES).join("\n") + "\n";
}

export function makeTracer({ exec, readTextFile, writeTextFile }, file) {
  let chain = Promise.resolve();
  // Records the action, then (without holding anything up) what git says is staged afterwards.
  return function trace(entry, cwd, on) {
    chain = chain.then(async () => {
      let staged = null;
      try {
        const r = await exec("git", ["--no-optional-locks", "diff", "--cached", "--name-only"], { cwd, on });
        if (r.code === 0) { const all = r.stdout.split("\n").filter(Boolean); staged = { count: all.length, files: all.slice(0, SHOW) }; }
      } catch {}
      const cur = await readTextFile(file).catch(() => null);
      await writeTextFile(file, append(cur ?? "", { t: Date.now(), ...entry, stagedAfter: staged }), cur);
    }).catch(() => {});
  };
}
