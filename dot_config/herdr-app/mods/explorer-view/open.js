// Kept identical in mods/explorer-view and mods/changes-view (mods cannot import across folders).
// Opens an item ({kind: "file" | "diff", abs, rel, root, on}) in the focused tab's viewer pane,
// splitting one off to the right of the focused pane if the tab has none. Used by Files/Changes.
// focus: true (Enter) moves the keyboard to the viewer; otherwise it stays where it was.
import { panes, focused, run, shared, setShared } from "herdr";

// How long herdr gets to carry out a pane.go before focusPane checks where it landed.
export const SETTLE_MS = 100;

// Moves the keyboard to a pane: the viewer pane when a file opens with Enter, or the pane the
// panel was entered from when Cmd+h leaves it. pane.focus only makes a pane herdr's focused one.
// For a mod pane that isn't enough, because the mod doesn't then hold the keyboard: the viewer's
// keys (keys.json "mod:viewer", its split keys) don't apply, and herdr's own split runs instead,
// in the space's folder. pane.go does hand a focusable mod the keyboard. Files and Changes sit right
// of the panes (layouts/dev.json), so going left from them lands on the pane nearest that edge,
// the most recently focused one first: normally the viewer. If it lands anywhere else (herdr
// starts from the focused pane, not the panel, when the panel was clicked), the check falls back
// to pane.focus: the viewer still has the keyboard, only without its own keys, as before.
export function focusPane(pane, cx) {
  if (!panes().some(p => p.pane === pane && p.mod === "viewer")) { run("pane.focus", { pane }); return; }
  // Already herdr's focused pane (a fresh viewer: pane.split focuses it): going left from it would
  // only flick the keyboard to the pane beside it and back.
  if (focused()?.pane === pane) return;
  run("pane.go", { direction: "left" });
  cx.timer.after(SETTLE_MS, () => { if (focused()?.pane !== pane) run("pane.focus", { pane }); });
}

export function openInViewer(item, cx, after, focus = false) {
  const f = focused();
  if (!f?.tab) return;
  const tabs = { ...(shared("viewer.tabs") ?? {}) }, items = { ...(shared("viewer.items") ?? {}) };
  const all = panes().filter(p => p.mod === "viewer"), mine = all.find(p => p.tab === f.tab);
  // Forget viewers whose tab no longer has one (closed pane or tab).
  const live = new Set(all.map(p => p.tab));
  for (const tab of Object.keys(tabs)) if (!live.has(tab)) { delete items[tabs[tab]]; delete tabs[tab]; }
  const fresh = !(mine && tabs[f.tab]);
  const vid = fresh ? `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` : tabs[f.tab];
  items[vid] = { ...item, n: Date.now(), focus }; tabs[f.tab] = vid;
  setShared("viewer.items", items); setShared("viewer.tabs", tabs);
  const name = item.rel.split("/").pop() + (item.kind === "diff" ? " · changes" : "");
  if (!fresh) { run("pane.rename", { pane: mine.pane, name }); if (focus) focusPane(mine.pane, cx); after?.(cx); return; }
  run("pane.split", { direction: "right", ...(f.pane ? { pane: f.pane } : {}), mod: "viewer", props: { vid } });
  // The new pane appears after this call returns: name it (and hand back the keyboard) shortly after.
  cx.timer.after(150, cx => {
    const p = panes().find(p => p.tab === f.tab && p.mod === "viewer");
    if (p) { run("pane.rename", { pane: p.pane, name }); if (focus) focusPane(p.pane, cx); }
    after?.(cx);
  });
}
