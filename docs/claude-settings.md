# Claude Code settings — decisions

`~/.claude/settings.json` is **strict JSON** — no comments, no trailing
commas; one violation and Claude Code silently rejects the entire file
(every setting, every hook goes dark). This sidecar is where the
annotations live instead.

The source is not a JSON file any more: `dot_claude/modify_settings.json` is a
chezmoi `modify_` script (bash + jq) that holds the managed block in a heredoc
and merges it with the live file. So validate by running it, not by parsing it.
From the repo root, after every edit:

```sh
echo '{}' | bash dot_claude/modify_settings.json | python3 -m json.tool
```

A syntax error in the managed block makes jq fail and the command exit
non-zero; a clean run prints the settings chezmoi would write on a machine
with no live file.

## Provenance

The candidate list came from Matt Pocock's config (preserved verbatim at
`git show 46f5564^:dot_claude/settings.json`). Each item was auditioned
against Phil's actual usage on 2026-07-28, not adopted wholesale.

## Adopted

| Setting | Why |
|---|---|
| `permissions.deny: AskUserQuestion` | The Q&A widget overlaps terminal output, making it unreadable; Phil's standing preference is plain questions in replies. Bare-name deny removes the tool from context entirely. |
| `permissions.deny: EnterPlanMode, ExitPlanMode` | Plan mode unused; Phil moving off `opusplan`. Gotcha: with ExitPlanMode denied, manually toggling plan mode (shift+tab) has no approval flow — don't. |
| `enableArtifact: false` | Never used; ~1.5–2K tokens/session dormant (unverified in docs). Artifacts are live web pages published to a private claude.ai URL; off means Claude writes local HTML instead. Renamed 2026-12-01 from the deprecated `disableArtifact: true`. Flip to `true` (or remove) to restore. |
| `env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1"` | Code Mode (experimental, CLI only, v2.1.323+): Claude writes JavaScript that batches several tool calls into one step. Must live in user settings — project settings files ignore it. Not available in the Desktop Code tab, VS Code, cloud sessions, `-p` or the Agent SDK. First session asks "Yes, turn on Code Mode". Docs: https://code.claude.com/docs/en/code-mode.md. Flip to `"0"` or remove to disable. |
| `sandbox.enabled: false`, `sandbox.autoAllowBashIfSandboxed: true` | Adopted 2026-12-01, disabled 2026-12-07 (flip `enabled` back to `true` to restore; the text below describes the enabled behaviour). Bash runs inside the OS sandbox (Seatbelt on macOS: filesystem + network isolation), and sandboxed commands skip the permission prompt; anything that must escape the sandbox still asks. Gotcha: `/sandbox` writes to the *project-local* `<cwd>/.claude/settings.local.json` (git-ignored globally), so toggling it there only affects that one directory — manage it here instead. |

| `workflowKeywordTriggerEnabled: true` | Adopted 2026-12-01: pins the "ultracode" keyword trigger on, so typing `ultracode` in a prompt opts that turn into the Workflow tool. This is already the default (`?? true` in the binary); setting it explicitly means a default change can't silently turn it off. It does **not** set `ultracode: true`, which would plan a workflow for every substantive task. |
| `skipWorkflowUsageWarning: true` | Kept. Not in the public docs, but real: an `@internal` schema key, *"Whether the user has accepted the multi-agent workflow usage warning. Until set, auto permission mode prompts before running a workflow."* Claude Code writes it when you accept that prompt; managing it saves re-accepting per machine. |
| `enabledPlugins: superpowers@claude-plugins-official: false` | Disabled 2026-12-01 and pinned to `false`, not just removed, so a `/plugin` re-enable gets reverted on the next apply. Why: its `brainstorming`/`writing-plans` skills commit spec and plan files under `docs/superpowers/` (not how Phil works), and it overlaps or conflicts with his own skills (`using-git-worktrees` vs `worktree-provisioning`; `brainstorming`/`writing-plans` vs `grilling`/`unpack-ask`/`plan-work`; `systematic-debugging` vs `diagnosing-bugs`; its TDD and review skills vs `tdd`/`review`). Its session-start "if there's a 1% chance, you MUST invoke a skill" injection also made skills fire unasked. A project's `.claude/settings*.json` can still turn it on for that project, because project scope beats user scope. |

## Deliberately not adopted (yet)

| Candidate | Why not |
|---|---|
| `env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1"` | Off on purpose (2026-12-01). If it lands anywhere it goes in this `env` block, not fish: the settings `env` block is the documented route, and herdr-launched sessions may not inherit a fish login environment. The plan is for herdr to start a teams session when one is wanted (`claude --agent-teams` turns it on for one session), not to change every session's delegation. Claude Code's only pane backends are `tmux`/`iterm2`; elsewhere teammates are in-process. |

## Runtime-owned keys (preserved, not managed)

`modify_settings.json` keeps these from the live file instead of overwriting them, because Claude Code writes them itself:

| Key | Written by |
|---|---|
| `model` | `/model` |
| `autoCompactEnabled` | the `/config` auto-compact toggle |

Key *order* also follows the live file (`order_like` in the script), so Claude Code's re-serialisation no longer shows up as `chezmoi diff` noise. Only real value changes produce a diff.

## Auditioned and rejected

| Candidate | Why not |
|---|---|
| `disableClaudeAiConnectors` | The Engagement PKB ingest machinery (weekly-ingest/triage) runs on claude.ai connectors (Slack, Atlassian, PagerDuty, Calendar); `true` in any scope wins globally, so it can't be re-enabled per-project. Slim instead by disconnecting unused connectors on claude.ai. Correct spelling matters: `disableClaudeConnectors` is silently ignored. |
| `disableWorkflows: true` | Was adopted 2026-07-28 (never used; ~3K tokens/session dormant), reversed 2026-12-01: Phil wants workflows enabled. Key removed from the managed block; `skipWorkflowUsageWarning: true` stays. |
| `disableBundledSkills` | ~1–1.2K tokens/session for the whole tier, with real automatic-trigger benefit (claude-api, dataviz, update-config). Cheapest thing in context; deny individual skills if one ever misbehaves. |
| deny `SendMessage` | How a session continues a background agent it spawned. |
| deny `ScheduleWakeup`, `CronCreate/Delete/List` | Machinery behind /loop and /schedule — possible future use. |
| deny `ReportFindings` | Renders /code-review findings as typed UI; impact of losing it unexplored. |
| deny `PushNotification`, `RemoteTrigger`, `DesignSync`, `NotebookEdit` | Deferred tools costing ~a line each — denying is tidying for its own sake. |

## Context-weight audit (2026-07-28)

Per-session injected weight, measured/estimated:

- Agent roster (`~/.claude/agents`, 125 vendored example agents): **~7.3K
  tokens** → deleted (recoverable: `git show c463198 -- dot_claude/agents`).
  Deployed copies need one manual `rm -rf ~/.claude/agents` per machine —
  chezmoi does not remove orphaned targets. Check for unmanaged extras first.
- Datadog MCP ×3 (global in `~/.claude.json`): ~5–7K tokens, paid by
  personal-context sessions too. Left alone; context-scoped tool loading is
  fog on the wayfinder map (engineering-OS concern, not a settings hack).
- claude.ai connectors: ~2–3K; prune unused connectors account-side.
- Workflow + Artifact schemas: ~4–5K → the two disable flags above.
- Bundled skills: ~1–1.2K → kept.
