// Pure helper, no herdr imports (`node --test mods/changes-view` covers it).
import { stageState, isConflict } from "./staging.js";

// What the file list will look like once a stage or unstage lands, so the checkboxes can change the
// moment they are clicked instead of after git and a whole-repo refresh. The refresh that follows
// replaces this with git's own answer. `paths` are what the write is given: files, folders, or ".".
export function ticked(files, paths, stage) {
  const hit = (p) => paths.some((q) => q === "." || p === q || p.startsWith(q + "/"));
  return files.map((f) => {
    if (isConflict(f.xy) || !hit(f.path)) return f;
    const [x, y] = f.xy;
    const xy = stage
      ? (f.fresh || x === "?" ? "A " : x === " " ? "M " : x + " ")
      : (f.fresh || x === "A" ? "??" : " " + (y === " " ? "M" : y));
    return { ...f, xy, stage: stageState(xy) };
  });
}
