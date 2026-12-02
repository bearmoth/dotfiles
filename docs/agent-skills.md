# Agent skills

Skills for Claude Code, pi, Codex and other agents live in **`~/.agents/skills/`**,
the cross-agent standard location. Claude Code doesn't read that directory, so
each skill gets a relative symlink at `~/.claude/skills/<name>` pointing to it.

There are two sources:

| Kind | Managed by | Source of truth |
|---|---|---|
| Third-party (`mattpocock/skills`, `github/gh-stack`) | the [`skills`](https://github.com/vercel-labs/skills) CLI (`npx skills`) | upstream repo; commit recorded in `~/.local/state/skills/.skill-lock.json` |
| Phil's own (`diary`, `knowledge-routing`, `registry-maintenance`, `worktree-provisioning`) | chezmoi | `dot_agents/skills/<name>/`, plus `dot_claude/skills/symlink_<name>` |

## Third-party skills

`.chezmoiscripts/run_onchange_after_30-install-agent-skills.sh.tmpl` holds the
list of sources and installs every skill from each one:

```sh
npx skills add <source> -g -a claude-code pi -s '*' -y
```

- **`-a claude-code pi`, not `-a claude-code`.** In its default `auto` mode the CLI
  symlinks from a shared copy only when the targets use *different*
  directories. With Claude Code as the only target it copies straight into
  `~/.claude/skills` and never writes `~/.agents/skills`. Adding `pi`, whose global
  directory is `~/.agents/skills`, produces the shared copy plus the Claude symlink.
- **Telemetry is off** (`DISABLE_TELEMETRY=1`).
- **Install over an old copy.** The CLI replaces existing real folders at either
  target, so leftover vendored copies don't need cleaning up first.
- **The lock is not managed.** It records the installed commit and changes on
  every update. It lives at `~/.local/state/skills/`. `~/.agents/.skill-lock.json`
  is an older location.

The script re-runs only when its own content changes. To add a source, add it to
`SOURCES` and run the CLI command above once.

### Updating

```sh
npx skills update -g            # every global skill, to the latest upstream commit
npx skills update -g tdd        # one skill
npx skills update -g --discover # also install skills upstream added since
npx skills ls -g                # what's installed and which agents see it
```

## Phil's own skills

These are written and maintained here, so chezmoi deploys them to
`~/.agents/skills/<name>`. Each one has a `symlink_<name>` in `dot_claude/skills/`
containing `../../.agents/skills/<name>`. `.chezmoiignore` lists `!.agents/skills/**`,
because the blanket `*.md` ignore would otherwise drop every `SKILL.md`.

## Applying

Apply only the skill paths. A blanket `chezmoi apply` also runs every
other changed script:

```sh
chezmoi apply ~/.agents/skills ~/.claude/skills
```

## Still vendored in `dot_claude/skills/`

Five skills that `mattpocock/skills` has since removed upstream:
`design-an-interface`, `edit-article`, `request-refactor-plan`,
`ubiquitous-language` and `writing-great-skills`. They stay until each one is
either dropped or adopted as Phil's own (moved to `dot_agents/skills/`).
