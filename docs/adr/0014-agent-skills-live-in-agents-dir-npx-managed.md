# Agent skills live in ~/.agents/skills; third-party skills are npx-managed

Third-party skills (`mattpocock/skills`, `github/gh-stack`) used to be copied
by hand into `dot_claude/skills/`, and chezmoi deployed them as real
directories in `~/.claude/skills/`. Nothing recorded which upstream commit a
copy came from. The last sync was 2026-07-15, and four months and 265 upstream
commits later, "are there updates?" took a hash comparison against upstream's
entire history to answer. A second, newer copy had meanwhile accumulated
untracked in `~/.agents/skills/`, where no harness Phil uses was reading it.
Decided 2026-12-02 (#117): **every skill's real copy lives in
`~/.agents/skills/<name>`, and Claude Code reaches it through a relative
symlink at `~/.claude/skills/<name>`. Third-party skills are installed and
updated by the `skills` CLI (`npx skills`), not vendored. Phil's own skills
stay chezmoi-managed, deployed to the same place.**

## The principle

- **The installer that knows the upstream commit owns the copy.** The `skills`
  CLI records each install's source and commit in its global lock
  (`~/.local/state/skills/.skill-lock.json`), so `npx skills update -g` is
  the whole update story. Vendoring throws that information away at copy time.
- **One location, read by every agent.** `~/.agents/skills` is the
  cross-agent standard: pi, Codex and others discover it natively. Claude Code
  doesn't, so it alone gets symlinks. Nothing is installed once per agent.
- **chezmoi manages what Phil writes, not what he consumes.** Own skills
  (`dot_agents/skills/`, plus `symlink_` entries in `dot_claude/skills/`) are
  authored here. Third-party skills are declared by source in a
  `run_onchange_after_30-install-agent-skills` script, so a new machine
  converges on `chezmoi apply`.

## Mechanics worth knowing

- **Pass `-a claude-code pi`, not `-a claude-code`.** In `auto` mode the CLI
  symlinks from a shared copy only when targets use different directories.
  With Claude Code as the only target it copies straight into
  `~/.claude/skills` and never writes `~/.agents/skills` (measured in the
  pilot). Naming `pi`, whose global directory is `~/.agents/skills`, gives
  the shared copy plus the symlink.
- **The lock is not managed.** It changes on every update, and the install
  script re-derives state from the sources list.
- **Upstream deletions are manual.** `update -g` reports them, and in
  non-interactive mode leaves them installed. Remove them with
  `npx skills remove -g`.
- **Applying is targeted.** Use `chezmoi apply ~/.agents/skills ~/.claude/skills`.
  A source that still vendors a skill would turn its symlink back into a real
  directory, so a vendored copy and an npx install never coexist.

## Considered options

- **Keep vendoring, record the upstream commit by hand** — rejected. It keeps
  local editability, but in practice there were no local edits to keep: every
  vendored file but one was a byte-exact copy of some upstream version. Phil
  would also have to be the updater.
- **A chezmoi `git-repo`/`archive` external pinned to a commit** — rejected.
  Upstream's layout (`skills/<bucket>/<name>/`) doesn't match the flat
  `<name>/` the harnesses need, buckets are reshuffled upstream (the
  `personal/` and `deprecated/` buckets vanished), and it would still need a
  per-agent link step. The CLI already does the flattening and linking.
- **`npx skills` with `--copy` into `~/.claude/skills` only** — rejected. It
  is Claude-only, and pi would still need the extra path in its settings.
- **Keep pi's `skills: ["~/.claude/skills"]`** — rejected (#118). pi reads
  `~/.agents/skills` natively, so the extra path only produced duplicates.

## Consequences

- Upstream behaviour changes arrive on update, not on review. The first one
  was the `CONTEXT.md` → `GLOSSARY.md` rename, accepted deliberately (#118).
- Skills are installed at whatever commit upstream HEAD is when the script
  runs, so two machines can differ until both run `npx skills update -g`.
- See `docs/agent-skills.md` for the operating guide.
