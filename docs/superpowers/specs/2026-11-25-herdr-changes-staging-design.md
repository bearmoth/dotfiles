# herdr-app Changes: staging with checkboxes — design

Refs bearmoth/dotfiles#65. Mods live in `~/.config/herdr-app/mods/` (tracked under
`dot_config/herdr-app/mods/`): `changes-view` (sidebar tree), `viewer` (diff pane).

## Why

The Changes sidebar is meant for a keyboard-driven review → stage → commit flow. Today it
can't stage anything, and **Commit runs `git add -A` first, so it commits everything** no
matter what is staged. That's the bug this fixes. Staging should be visible and
controllable from both the sidebar and the open diff, with no surprises about what a
commit will contain.

## Goals

- Stage and unstage per file and per folder from the sidebar (click or space).
- Stage and unstage the open file from the diff pane (click).
- Show part-staged files truthfully: what's staged and what isn't, in the diff.
- Commit only what's staged. Never commit a part-staged file whole.
- Tab between the tree and the commit message, so the whole flow works from the keyboard.

## Non-goals (for now)

- Staging individual hunks or lines (the sectioned diff is designed so this can come later:
  every hunk belongs to exactly one section).
- Restyling diff rows (hollow vs filled, as in Zed). We tried it in the spike and dropped it.
- VS Code-style "Staged" and "Changes" lists in the sidebar, where files move between lists.
- Keyboard shortcuts for staging while the diff pane is focused.

## Anti-goals

- Committing something you didn't stage, or committing silently when nothing is staged.
- A checkbox-like control that isn't clickable.

## Approaches considered

For how the diff shows a part-staged file:
- **A. Two sections in one diff (picked).** "Staged" is last commit to index (`git diff
  --cached`), and "Not staged" is index to working file (`git diff`). Each is exact and
  needs no merging logic. The cost is that nearby staged and unstaged edits appear in
  different places. Sticky headers make it clear at a glance which section you're in.
- **B. One diff from the last commit with each change labelled (Zed's way).** It reads in
  file order, but git gives no such diff. Interleaved edits merge into one block, and a
  line edited after staging loses its staged version. Rejected.

For Commit when nothing is staged: **disabled (picked)** over "Commit all" fallback, which
is too easy to trigger by mistake.

## Design

### Sidebar (changes-view)

- **Tri-state checkbox per row**, files and folders: ✓ staged, ☐ not staged, – part
  staged. A folder's state comes from every file under it.
- **Toggle rule:** ✓ unstages. ☐ or – stages *everything* under the row (whole file or
  whole folder). The same rule applies on click and on **space**, which acts on the cursor
  row.
- **One status letter for the change type**, as today: `M`, `A`, `D`, untracked `?`, and a
  red `U` for a conflict. Whether it's staged is the checkbox's job. We considered two
  letters in the lazygit style and leaned against them, since they mostly repeat the
  checkbox. Revisit once it's on screen.
- **Stage all** button in the sidebar header. It stages every change. It reads "Unstage
  all" when everything is already staged.
- **Commit** runs `git commit -m` only, with no `add`. The button reads "Commit N files",
  N being the files with anything staged. It's disabled when N is 0.
- **Tab / shift-tab** move the keyboard between the tree and the commit message box, both
  ways.

### Diff pane (viewer)

- **Sections:** "Staged" first, then "Not staged". A section is shown only if it has
  changes. An untracked file shows only "Not staged · new file". Line numbers restart per
  section. The spike already does this, in `mods/viewer/main.js`.
- **Sticky header:** the current section's header stays pinned at the top of the diff. It
  is plain text, green for Staged and yellow for Not staged, with no checkbox in it.
- **Checkbox in the pane's top-right header** for the whole file, with the same three states
  and toggle rule as the sidebar. Clicking it is the only way to stage from the pane.

### git commands (my calls)

- Stage a file or folder: `git add -A -- <path>`. This covers edits, deletions and new files.
- Unstage: `git restore --staged -- <path>`. In a repo with no commits:
  `git rm --cached -r -q -- <path>`.
- Writes don't pass the read-only flags (`READ`). Reads keep them.

## Constraints

- No polling. Refreshes come from folder watches and focus, as today.
- Keep the three mods separate (explorer-view, changes-view, viewer).
- Every `setShared` re-renders every mod, so use it sparingly and don't create new keys
  per file.
- Keys go in `keys.json.tmpl` (using `$cmd`), and live edits get copied back into the branch.

## Left to the builder

- **Refreshing after staging from the viewer.** Staging writes `.git/index`, which the
  sidebar's folder watch should pick up. Verify this first. If it doesn't, the viewer
  needs a cheap way to nudge the sidebar (one shared timestamp key), and the sidebar the
  viewer, since the viewer re-reads its diff on its own watch.
- **The sticky header lags when dragging the scrollbar.** It only redraws on wheel or
  keyboard input today. Fix it without polling, or accept the lag if there's no event to
  hook.
- **Tab in the message box.** Find out whether the Input consumes Tab. If it does, route
  Tab through a `mod:changes-view` key binding.
- **Errors.** Show a failed stage or commit as the existing one-line note in the sidebar.

## Found while building (2026-11-25)

- **Refresh after a write:** confirmed. On macOS `watchFolder` is recursive and includes
  `.git`, so a `git add` from anywhere, the viewer included, refreshes Changes. Checked by
  staging from the CLI while the panel was showing the demo repo. No shared nudge key needed.
- **Tab in the message box:** handled in the panel's `on_key_down`. Tab in the tree focuses
  the input, and Tab in the input focuses the tree. Not yet confirmed by hand that the Input
  passes Tab up. If it doesn't, add `tab` → `changes-view.cycle-focus` under
  `mod:changes-view`.
- **Pinned header while dragging the scrollbar:** repainted from `on_mouse_move` while the
  left button is held, which is an event, not polling. Not yet confirmed by hand.

## Addendum (2026-11-25): conflicts and long diffs

### Why
A conflicted file (`UU`, `AA`, `DD` and the other unmerged states) used to draw git's combined
diff wrongly. Worse, Stage all, or ticking its folder, staged it, which marks it resolved in
git even with conflict markers still in it. Separately, a 1,500-line cap copied from the stock
Changes mod could silently hide the whole Not staged section.

### Design
- **A fourth state, `conflict`.** A conflicted file shows a red `!` box instead of a checkbox,
  and keeps the red `U`.
- **Marking a file resolved.** Clicking the `!` box or pressing space on the file (or using
  the viewer header's box) re-reads the file. If it still has conflict markers (a line
  starting with `<<<<<<<`, `|||||||`, `=======` or `>>>>>>>` followed by a space or the line
  end), nothing is staged and a note says "Still has conflict markers". Otherwise the file is
  staged, which marks it resolved.
- **Folders and Stage all never stage a conflicted file.** Conflicted files are excluded from
  the write. A folder's state comes from its non-conflicted files, and a folder holding only
  conflicts shows `!` and does nothing. With conflicts present, the button reads
  "Stage all (N conflicts skipped)". Unstage writes exclude conflicted files too, so they stay
  unmerged.
- **Conflict view in the diff pane.** A single **Conflicted** section shows the working file's
  conflict blocks, with 3 lines of context and `@@` separators between blocks:
  - your side (between `<<<<<<<` and `=======`, or `|||||||`) in blue
  - their side (between `=======` and `>>>>>>>`) in magenta
  - the base (between `|||||||` and `=======`) dimmed
  - marker lines in a plain muted style
  With no markers left, the section reads "No conflict markers left · tick the box to mark
  resolved".
- **Paths.** Each path is written as `:(literal)<path>`. A bulk write (a folder, or Stage
  all) names the folder itself, or `.` for the whole repo, unless a conflicted file is under
  it. In that case it names every other listed file under it instead. Exclusions were tried
  first and don't work: on git 2.56, `git add -A -- . ':(exclude)f'` still stages an unmerged
  `f`. This was checked against a real merge conflict.
- **Long diffs.** Each section is capped separately at 20,000 lines and ends with a visible
  "… N more lines" row. The per-line cap (4,000 characters) stays. The overall 1,500-line cap
  is removed.

### Resolving conflicts (decided 2026-11-25: option C)
- **The conflict view shows the real marker lines**, coloured by side: `<<<<<<< HEAD` blue,
  `|||||||` grey, `=======` the split, `>>>>>>> feature` magenta. Each side's lines have a
  matching bar down the left. Marker lines carry no line number, and a small dim tag after
  the marker says *current*, *original* or *incoming*.
- **Original lines are shown (diff3).** git is set to `merge.conflictStyle = zdiff3` in the
  managed git config, so every conflict block includes the lines as they were before either
  side changed them. They're drawn grey and italic with a faint grey tint, for reference.
  Files conflicted before the setting can be redrawn with
  `git checkout --conflict=zdiff3 -- <path>`.
- **VS Code's wording, the same in every file.** Marker names vary (`HEAD`, a branch,
  `ours`), so buttons don't use them. "Current" is the branch you're on, "incoming" the one
  coming in.
- **Per-block buttons** on each `<<<<<<<` row: *Keep current · Take incoming · Keep both*.
  "Both" is current then incoming, with the original dropped. They rewrite that block through
  `writeTextFile(path, next, shownText)`, which refuses if the file changed since it was
  shown. Then the pane says "File changed since it was shown · reloaded" and reloads. Local
  folders only, since `writeTextFile` can't reach other machines.
- **Whole-file buttons** in the header: *Keep all current* and *Take all incoming*, which run
  `git checkout --ours/--theirs -- <path>`. These also work on remote machines.
- **No button marks the file resolved** by itself. Ticking the box does that, once the
  markers are gone. No keyboard shortcuts in the viewer.
- **Edits from elsewhere** (vim, say): the repo watch reloads the view on save. Resolved
  blocks disappear, and with none left the view reads "No conflict markers left · tick the
  box to mark resolved".
- **CRLF files:** markers are still recognised, and line endings are kept when a block is
  rewritten.
- **Open:** whether to add a "Compared with HEAD" section, so a conflicted file's other
  changes (clean merges, your own edits away from the blocks) are visible too.

## Addendum (2026-11-25): finishing conflicts, then hunks

### Decided
- **Conflicts group.** Conflicted files leave the tree and are listed by full path in a
  **Conflicts · N** group pinned above it, with a divider. Folder boxes and Stage all only
  cover the tree, so they never touch a conflict. A file joins the tree once marked resolved.
  This is the only time a file moves between lists. We chose it over VS Code's three lists
  (Merge Changes / Staged / Changes) because those list a part-staged file twice and move
  files on every stage.
- **No automatic resolve.** "Resolved" means staged, and staging takes the whole file, so it
  always takes a click. When a file has no markers left its red `!` box becomes an empty box
  (nothing is staged yet, so no tick) with a green **ready** tag after its name; ticking it
  marks the file resolved.
- **The viewer header's stage control** is one click target: the box plus a word for it,
  *Staged*, *Part staged*, *Not staged*, *Conflicted*, or, for a ready conflict, *Mark
  resolved* with a green outline. The old "changes" label is gone.
- **Nothing staged is hidden.** Once a conflicted file has no markers left, the viewer shows a
  single green **Resolved · will be staged (compared with last commit)** section in place of
  the Conflicted one, hunks labelled "line N" like the conflict view (`git diff HEAD --
  <path>`): exactly what Mark resolved stages, including the merge's clean changes outside the
  blocks. It's hidden while markers remain, when it would only repeat the blocks with the
  markers as numbered added lines.
- **Line numbers** are the line's position in the version a section ends at: Conflicted and
  Resolved both use the working file, so they agree; Staged uses the staged version, so
  it can differ from Not staged. Marker lines in the conflict view take a line but show no
  number. Deleted lines show their old-version number (one gutter column, not GitHub's two).
- **Resolved to the same as the last commit.** Such a file drops out of `git status` (VS Code
  does the same). Whichever way it was resolved (sidebar, viewer, terminal), the sidebar
  notices a conflicted file leaving status and shows a muted note: "<path>: resolved · same as the last commit,
  so nothing to stage".
- **Merge commits.** While merging (`MERGE_HEAD` exists) Commit is allowed with nothing staged,
  since a merge commit is valid even when the result matches HEAD. The button reads "Commit
  merge".
- **Hunk buttons (built).** On each `@@` row: Staged hunks get **Unstage**; Not staged hunks get
  **Stage** and **Discard**. Discard is two clicks: it turns into **Really discard?** for a few
  seconds (option A, over one-click-with-Undo and no Discard). Untracked files stage whole only.
  No splitting hunks or picking lines yet. Conflicted files keep their conflict buttons only.
  The hunk's patch (file header plus that one hunk) goes to `git apply [--cached] [-R]`
  through `sh -c 'printf %s "$1" | git apply …'`, since `exec` has no stdin. git refuses a
  patch that no longer applies, and the viewer then reloads with the error. Checked against
  real git with two hunks: each button moves only its own hunk.
  **Limit:** the patch is one process argument. Linux caps a single argument at about 128 KB,
  so a huge hunk fails there (shown as an error, nothing lost). macOS allows far more.

## Addendum (2026-11-26): diff signs and colours

### Decided
- **`-`/`+` signs.** A one-character column between the line number and the code. It's a
  margin decoration (VS Code style), not part of the text. Red `-` on removed lines, green `+` on added
  lines (Resolved sections included). It's blank on context lines, `@@` rows, section headers and every
  conflict row, because a conflict side hasn't been added or removed yet and its side bar
  already says which side it is. The diff's min width counts the sign column.
- **Stronger colours.** Phil compared the options side by side, rendered in his theme. A
  table of alpha values didn't let him judge.
  - Added and removed rows: `48` (was `18`).
  - Conflict content rows: `4c` (was `1c`).
  - Conflict marker rows (`<<<<<<<`, `=======`, `>>>>>>>`): `b3` (was `30`). They act as
    strong headers around each block.
- **Contrast rule.** Text on a strongly tinted row must not share the tint's hue. Phil's
  `ansi4`/`ansi5` are pastel, so blue text on a blue tint, and the dim grey line numbers, both
  disappeared as the tint grew. On marker rows the text, line numbers and the current/incoming
  tag are near-white (`t.foreground`, the number at `b3` and the tag at `cc` alpha). Current and
  incoming content rows get near-white line numbers too. The `|||||||` original marker and its
  lines stay dim on purpose, so the original recedes.

## Addendum (2026-11-27): side by side when there's room

### Decided
- **One line-number column, not two.** A build with old and new number columns (GitHub's inline
  style) was tried and reverted. With the `-`/`+` signs, a second column only adds width and
  confusion. Inline keeps one column, and deleted rows show their old number.
- **Side by side (horizontal) when the pane is wide, inline (vertical) when it's narrow.** The
  switch is automatic, with no toggle, and it happens live as the pane is resized (`on_size_change`
  on the diff body).
  - **The threshold** is each half fitting at least 48 columns of code plus its number and sign.
    That fits the usual ~1000px viewer. Phil compared 48, 64 and 80 rendered at true width. 80 per
    side needs about 1570px, so it would never have kicked in.
  - **Above the threshold the halves grow with the pane.** 48 is a minimum, not a fixed width.
- **Ordinary diffs only.** Staged, Not staged and Resolved sections can split. Conflict files stay
  inline because their three sides don't map onto two columns (`canSplit`). A file with both a
  conflict and ordinary changes is a conflict file and stays inline.
- **Layout** (`splitRows` in `diff.js`, pure and tested):
  - Old file on the left, new file on the right. Each side has its own line numbers.
  - Context lines appear on both sides.
  - A run of removed lines followed by added lines pairs row by row. Extras face a faintly striped
    empty cell.
  - Section headers and `@@` rows stay full width and are the same row objects, so `sectionAt`,
    the sticky header and the hunk overlays still work.
  - **A whole-file add or delete stays full width.** Phil asked for this, because one half would
    be empty. It is decided per section, from the hunk headers: a section whose hunks start at
    `-0,0` (nothing before) or end at `+0,0` (nothing after) passes through as its inline rows. Other sections still pair. So a file that
    was added, staged and then edited shows its Staged section full width and its Not staged
    section side by side. If no section pairs (only a new file, say), the whole diff is the inline
    view (`sideBySide` returns null). An insertion elsewhere in a file still pairs, with or without context around it.
- **Stage, Unstage and Discard stay at the right end of the full-width `@@` row** in both layouts.
  They act on the whole hunk, and the button is in the same place whichever layout is showing.
- **Long lines scroll sideways, in sync, in side by side.** Phil couldn't review with `…`
  truncation. The lead chose synced scrolling over wrapping. Wrapping would break the fixed row
  height that the virtual list, `scrollTop`, the sticky header and the hunk and conflict overlays
  all rely on (`y = i * rowHeight`).
  - **One shared offset (`splitX`)** moves the code text of both halves together. Line numbers
    and signs stay put. Each half's text cell clips, and its text is shifted left by the offset.
    There's no `…` any more. Full-width rows inside a side-by-side view (a whole-file section)
    shift with the halves.
  - **Why not two native scroll areas:** gpui-kit's `ScrollHandle` can only be read (`offset()`).
    It can't be set, so two native areas couldn't be kept in step. The viewer drives "a custom
    viewport" from `on_scroll_wheel`, as the d.ts suggests.
  - **Input:** a transparent layer over the list, painted after it so it hears the wheel first.
    - It takes `delta.x` only when x is the larger axis. Trackpads report a little x on a vertical
      swipe, and taking that would creep the text sideways. Shift+wheel on macOS arrives as x, so
      it is covered too.
    - A purely sideways event (no y) is stopped, so the vertical-only list can't turn it into a
      vertical scroll. A diagonal goes on to the list, so its vertical part still scrolls. A plain
      vertical event is never stopped.
    - Shift+vertical wheel (Linux) is treated as sideways and stopped, so the list doesn't also
      move down.
    - When nothing overflows, nothing is taken or stopped, and Shift+wheel stays vertical.
  - **Limits:** each kind of row has its own limit: the widest line minus the code width visible
    there, plus a little room for the vertical scrollbar. One limit covers the halves and one covers
    full-width rows. The shared offset is clamped to `[0, max]`, the larger of the two. Each kind is
    drawn at `min(offset, its own limit)`. So in a mixed file, the short pairs stop at their end
    while a long full-width line scrolls on, and the reverse too; neither scrolls into blank space.
    The offset is re-clamped every render, which covers resizes and font-size changes. It goes
    back to 0 when another file opens or the layout flips. A reload of the same file keeps it.
  - **Indicator:** a thin, non-interactive thumb along the bottom of the body. Its width is the
    visible share of the kind that set `max`, and its position is the offset. It isn't drawn
    when nothing overflows.
  - The math (`clampShift`, `maxShift`, `limits`, `drawShift`, `sideways`, `thumb`) is in
    `hscroll.js`, pure and tested.
  - **Inline is unchanged.** It keeps its native sideways scroll.

### Later, if needed
- Left/right keys for the sideways offset (only the wheel and trackpad move it today).
- A full axis lock: a mostly sideways diagonal swipe still moves the list vertically by its
  small y. (A mostly vertical swipe no longer creeps the text sideways.)
- The scroll position can shift when the layout flips, because the two views have different row counts.

## Addendum (2026-12-01): staging you can trust, the commit box, the checkbox column

Built by a small team of agents from Phil's hand-test reports, each piece reviewed independently,
then hand-tested by Phil on the combined branch (lazygit, an agent's worktree, a held
`index.lock`, quick clicks, nested folders, Commit during staging, a locked 1Password, merge abort).

### Decided
- **The sidebar never shows something git hasn't done.** Git is the source of truth. A tick on
  click is a prediction laid over git's answer, kept only until git confirms or refuses it:
  - every write bumps a counter, and a ledger (`optimistic.js`) matches each prediction to the
    refresh that read git after that write. An older refresh can't undo a newer tick, and a
    refused write puts the box back to git's answer, with the reason (a held `index.lock` is named);
  - this fixed Phil's tick, untick, tick flicker (pinned by a repro test).
- **Outside changes are seen at once.** lazygit, a terminal or an agent:
  - the folder watch reloads both panes; in a main checkout it skips agents' worktree, object and
    lock-file churn (`watch.js`, kept identical in both mods);
  - a linked worktree (an agent's) keeps its index outside the folder, so its git dir gets a
    second watch;
  - the sidebar and the viewer tell each other about their own writes through the `git.changed`
    and `git.stage` signals, scoped to one repo, kept as a short history so two in one frame are
    both heard.
- **The commit box:**
  - Enter adds a line; Cmd+Enter commits, from the message box only (Phil: leave it there);
  - mid-merge it is prefilled from `MERGE_MSG` and cleared when the merge is aborted;
  - **Commit never runs on the boxes alone.** Every press is queued ("Committing…") and starts a
    fresh git read. It commits only once a read begun after the press has landed, no stage write is
    still running (the sidebar's in any folder, or a viewer file stage), and git has staged exactly
    what Phil saw. Otherwise it refuses with the reason: what's staged changed, git couldn't be
    read, the folder in focus was being looked up so no read could start, or Phil moved to
    another folder. A stage that failed meanwhile keeps its own note (a held `index.lock`) in
    front of the refusal. (Two PR #100 reviews found a commit could run on ticks git hadn't
    made: after a failed stage, during a viewer stage, after a folder switch mid-write.
    2026-12-02, follow-up A8: the lookup case used to say git couldn't be read.)
  - **The message is the one in the box at the press** (2026-12-02, follow-up A1; before, it was
    read when the commit ran, so text typed during the wait went into the commit and was then
    cleared). The box stays editable while the commit waits. Once the commit is in, only what was
    committed is cleared: text typed on from a new line after it stays, without the committed
    part. A box that was replaced, edited in the middle or carried on along the same line is left
    exactly as it is, as the next message (it can't be told from a new message that starts
    alike). If Phil has left the folder by then, the same is done to that folder's kept draft,
    and to the box if he is back. Emptying the box during the wait doesn't cancel the commit. A
    merge that ends or starts during the wait now counts as "what's staged changed", so a merge's
    message can't go out on an ordinary commit (the note still says "what's staged changed";
    a press made before the sidebar has shown a merge that started elsewhere is refused once).
    A commit git refuses says why in its folder even if Phil left and came back meanwhile
    (not yet if he is still away when it ends: that note is lost, as before).
    Known limits: a second Cmd+Enter is ignored, without a note, from the first press until its
    commit has ended, so a message fixed and pressed again during the wait isn't the one
    committed; a new message whose first lines are the whole committed message loses those
    lines; a merge replaced by another merge during the wait isn't noticed unless what's staged
    differs. Not yet seen in the app: whether putting the kept text back moves the caret (the
    tests fake the text box).
  - Known limit: a write herdr hasn't heard of can still go in if it lands between that read and
    `git commit`. Locally that is an instant (the folder watch forces another read for anything
    sooner). It is wider for a remote folder (no watch). A viewer hunk stage or unstage used to
    be in that window too (it sent no start signal, so Commit couldn't wait for it); since
    2026-12-02 (follow-up A4) it says when it starts, with no tick, and Commit waits for its end
    like a file stage's. If the hunk changed what's staged (an unstaged file became part-staged),
    the commit is then refused as "what's staged changed"; a hunk on a file that stays
    part-staged goes into the commit. A hunk discard sends no start: it doesn't write the index;
  - a failed commit says why in one line (a locked 1Password names the signing failure), keeping
    the message and what's staged.
- **Checkboxes in one column on the right** of the tree, aligned however deep a file is nested,
  instead of after each name. Long names cut with `…` before the box.
- **More than 1,000 changed files** (2026-12-02, follow-up A3). The tree draws the first 1,000
  and says so under the list. Before, everything past them was dropped from the list itself:
  the button said "Commit 1000 files" and committed 1,500, and the "what's staged changed" check
  couldn't see a file past the 1,000th. Now every changed file is kept; only the rows are capped
  (`tree.js`). The header count, the button, the commit's checks, Stage all's ticks and the
  conflicts group cover them all, and a folder's box counts its files that have no row. No extra
  git call: `git status` already listed them. Known limits, none measured in the app. The work
  now grows with the whole list: at 50,000 files, in node without its JIT (the nearest stand-in
  for the app's interpreter), rebuilding the list and tree takes about 60 to 80 ms on every
  refresh, click and viewer signal, a repaint's own walks 12 ms, and a commit press 10 to 50 ms
  (the stage log added about 115 ms per bulk write until dotfiles#99 removed it). And a bulk write that has
  to leave a conflict out names every other file one by one, which past roughly 20,000 files is
  more than one command line holds, so that write fails and its ticks are dropped (the exact
  error text hasn't been seen; before, it silently wrote only the first 1,000).
- **The stage log was temporary, and is gone** (removed by dotfiles#99). It recorded the screen
  against git before and after each write, in Phil's real repos, to catch the tick, untick, tick
  and "a different set of files" reports. This addendum first said it did so "without changing
  the timing it measures". That overstated it: each write in a local repo waited for the log's
  own read of git first (capped at 2 s); in the sidebar that wait sat inside the queue the writes
  run in, so every queued click paid for it. (Remote repos were never read for the log.)

### Found in hand-testing
- **A diff pane never watched its folder** when opened on screen, so lazygit's changes didn't
  reach it. Its watch start-up waited for `git rev-parse` and then used the `cx` render had
  handed over; herdr throws on a `cx` used after the call that gave it, and the spawned task
  swallowed the error. Each step now uses the `cx` its own callback got (`watchItem` in
  `pane.js`, tested with a fake `cx` that expires the way herdr's does). Neither `herdr-app
  check` nor `herdr-app status` can catch this kind: check never opens a diff, and a swallowed
  task error never reaches status.
- **A split from the diff pane started its terminal in the wrong folder** (2026-12-02, C16).
  herdr gives a split's new terminal the focused terminal's folder; a mod pane has none, and
  herdr then uses the folder the space was made in. In the Journal space that was another
  project. Phil confirmed it in two spaces, and that the repo root is the folder he wants. The
  fix is on our side: `keys.json` sends the two split keys, while the viewer has the keyboard,
  to the viewer, which runs `terminal.open` with the root of what it shows (the repo root,
  inside a repo) and the same placing (`splitCommand` in `pane.js`). One copy answers: the one
  that owns the focused tab's viewer. Wherever it can't be sure (no root to give, two viewer
  panes in the tab, herdr reporting another pane as focused, a copy that can't find its place)
  it falls back to an ordinary split, so the key the viewer took over doesn't go dead on those
  paths. It would still go dead if herdr handed the key to no shown copy, or reported no tab as
  focused; neither has been seen. If running the split throws, that is said in the viewer's
  header until the next key command that works (or anything else that resets that line: a
  stage action, another file); whether herdr throws on a refused command hasn't been seen
  either. Not fixed, because they belong to herdr's own mods: the
  split buttons in a pane's header and the pane menu still start in the space's folder when
  used on the diff pane. Not yet run in the app; what to check by hand is in the PR.
- **A fault around the folder watch is now said** (2026-12-02, follow-up A5). Two places lost
  errors. Both panes wrapped their watch in one `catch {}` meant for "herdr took the watch
  back", and it also swallowed an error thrown by the reload the watch triggers. And the diff
  pane's watch start-up task (the one the bug above threw in) had no catch at all, so herdr
  swallowed it. Now: a failed watch is still quiet (the sidebar starts it again at its next
  refresh; a diff pane stays as last loaded), while a reload that throws, or a start-up that
  throws, is shown, in the sidebar's note line ("Couldn't reload after a change: …") or the
  diff pane's header ("Reload failed: …"), and the watch carries on (`watcher` in `watch.js`,
  `watchItem` in `pane.js`). Either line stays until something else sets or clears that slot; a
  later reload that works does not clear it. In the sidebar that is a stage, a commit press,
  opening a file, another folder, or a failed write heard from the diff pane. In the diff pane it
  is a stage action, a sidebar write on that file, or another file. Still swallowed by herdr: an error thrown later, inside
  the task a reload spawns, and a reload started by a timer rather than by the watch.

### Later, if needed
- **One watcher per repo.** Every diff pane watches on its own, out of the 64 watches herdr shares
  between all mods, and a pane whose watch is refused (pool full) stays deaf until reopened. The
  sidebar could be the only watcher and broadcast outside changes on `git.changed`, which the
  viewer already handles; a viewer showing a repo the sidebar isn't watching would need a fallback.
