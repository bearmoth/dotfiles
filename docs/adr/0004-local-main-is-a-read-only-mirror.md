# Local main is a read-only mirror; worktrees are cut from origin

New worktrees base off `origin/<default-branch>` after a `git fetch` — never off the local default-branch checkout. Local main is a read-only mirror whose staleness is irrelevant, because freshness is a property of the *fetch* (which no working copy owns), not of any checkout. Basing off a feature branch is an explicit override the caller must state, never a default an agent infers. (Wayfinder ticket [#13](https://github.com/bearmoth/dotfiles/issues/13).)

This is deliberately the opposite of "keep local main fresh". That goal is the trap: it invites `git pull` on checkouts that are in use — the exact disturbance the worktree workflow exists to eliminate (agents branching on, pulling into, or committing to whatever checkout of a repo happens to be open, often master).

Enforcement is one deterministic git-guardrails hook rule: mutating git commands (`commit`, `pull`, `merge`, `rebase`, branch creation) are blocked when the target working tree is a **repo's** default-branch checkout that is *not* the session's own workspace root. The carve-outs are load-bearing:

- **The session's own workspace root is exempt** — a session started in a checkout owns it (this dotfiles repo commits on `main` legitimately).
- **Vaults are exempt entirely** — vault ≠ repo; vaults are never worktreed, and commit-on-main in the vault checkout is their designed write path. Their safety regime is routing/exposure ([ADR-0002](0002-exposure-is-a-one-way-ratchet.md)), not worktree isolation.
- **Unresolvable working trees are blocked loudly** — a repo that resolves to no context is a routing gap surfacing itself, never a silent pass.

## Considered options

- **Keep local main fresh; base worktrees off it** — the intuitive model. Rejected: it makes every provision depend on the state of a checkout something else may be using, and the "freshening" operations are precisely the destructive ones.
- **Per-repo criticality tiers** (relax the rule for low-stakes repos). Rejected structurally: tiers would require per-repo registry data, and the registry deliberately never enumerates repos. The uniform rule costs seconds (cut a worktree); the exemptions above already cover the legitimate cases.

## Consequences

- Provisioning is always current and never touches a checkout in use; local main drifting stale is by design, not neglect.
- The hook denial message points at the `worktree-provisioning` skill — enforcement teaches the correct path at the moment of failure.
- Stacked-branch workflows remain possible but explicit (`--base <ref>` stated by the caller).

## Amendment (2026-11-26)

The hook gains one carve-out: a **fast-forward-only sync** (`git pull --ff-only`, `git merge --ff-only origin/<default>`) is allowed on a mirror. It can only move the mirror to a commit origin already has, so no local work lands there, and refusing it was over-blocking. A plain `pull` (which can create a merge commit or conflicts), a non-ff merge, `rebase`, `commit` and branch creation stay blocked. "Never `git pull` a checkout to freshen it" is relaxed accordingly: freshening is still unnecessary for provisioning, but no longer forbidden.

The hook now parses the command into simple commands instead of matching text, so words inside another program's quoted arguments, heredocs or `echo` strings no longer trigger it. Targets it cannot resolve statically (`git -C $var`) still fail closed.

## Amendment (2026-12-02)

The default-branch rule is unchanged. One rule beside it is narrowed (Phil's decision, 2 December).

**Scratch repos.** "A repo that resolves to no context is blocked" stays, with one exception: a context-less repo under a temp directory (`/tmp`, `/var/tmp`, `$TMPDIR`) is exempt. Such a repo is a throwaway made for a test or a demo; there is no mirror to protect and nothing to add to the registry. Context comes from the origin remote before it comes from the path, so a clone of an owned repo under `/tmp` still resolves to its context and keeps the default-branch rule. A context-less repo anywhere else is still a routing gap.

**Read-only git.** `status`, `log`, `diff`, `rev-parse`, `ls-remote`, `worktree list` and the like are never inspected, whatever their path; that has been true since the 26 November parser. Of the 119 "unresolvable target" blocks in the audit log, 97 were commands that ran no mutating git at all, and came from the text-matching hook before it. One gap remained and is closed: listing forms of `git branch` (`--format=`, `--sort=`, `--merged`, `--contains`, `--points-at`) were classed as branch creation.

**Paths through a shell variable.** Nineteen of the other 22 "unresolvable target" blocks were one shape: `W=/abs/worktree; git -C $W commit`, or `cd $W && git commit`, aimed at a feature-branch worktree. The hook now resolves a variable when the command pins it down: set exactly once, to a literal, by a plain unconditional statement at the top level of the command, before it is used. It then vets the real target, so the same command aimed at a mirror is still denied — by the mirror rule, with the mirror message. Everything else still fails closed: a variable from the environment; one set twice, conditionally (`a && W=…`, inside `if`/`for`/`case`/`{ }`), in a subshell or a function, or by `for`/`read`/`eval`/`source`/`printf -v`; one used inside `bash -c` or a heredoc script; a value built from a substitution; multiple `cd` hops.

The strictness has one reason. If the hook believes a variable holds a path and the shell finds it empty, `git -C ""` runs in the current directory, which may be a mirror. So the hook only trusts an assignment it can prove ran, once, in the same shell process.

The hook is a seatbelt against an agent's habits, not a sandbox. It reads the command text, and a determined command can still hide a target from it (a nameref, another program that runs git). That limit is not new.
