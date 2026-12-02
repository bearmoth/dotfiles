"""Git guardrail (ADR-0004, amended 2026-12-02): read-only git is never
blocked for its path, and a context-less repo under a temp directory is a
scratch repo, not a routing gap. Neither loosens the default-branch rule."""

import os

import pytest

from test_git_guardrail import run_main


def world(tmp_path):
    """session: the session's own repo (feature branch). mirror: a default-
    branch checkout outside the session. wt: a feature-branch worktree
    outside the session."""
    paths = {}
    for name in ("session", "mirror", "wt"):
        paths[name] = os.path.realpath(str(tmp_path / name))
        os.makedirs(paths[name], exist_ok=True)
    repos = {paths["session"]: {"branch": "feature", "default": "main"},
             paths["mirror"]: {"branch": "main", "default": "main"},
             paths["wt"]: {"branch": "feature", "default": "main"}}
    return paths, repos


def reason(guardrail, monkeypatch, tmp_path, command, **kw):
    """None when allowed, else the deny reason. MIRROR / WT / SESSION / ROOT
    in `command` stand for the fixture paths."""
    paths, repos = world(tmp_path)
    for name, path in paths.items():
        command = command.replace(name.upper(), path)
    command = command.replace("ROOT", os.path.realpath(str(tmp_path)))
    res = run_main(guardrail, monkeypatch, tmp_path, command,
                   cwd=paths["session"], repos=repos,
                   project_dir=paths["session"], **kw)
    return res and res["hookSpecificOutput"]["permissionDecisionReason"]


# --- read-only git is never blocked for its path -----------------------------

READ_ONLY = [
    "git -C $REPO status",
    "git -C $REPO log --oneline -5",
    "git -C $REPO diff --stat",
    "git -C $REPO rev-parse --abbrev-ref HEAD",
    "git -C $REPO ls-remote origin",
    "git -C $REPO worktree list",
    "git -C $REPO show HEAD:file",
    "git -C $REPO fetch origin",
    "git -C $REPO merge-base --is-ancestor a b",
    "git -C $REPO branch",
    "git -C $REPO branch --show-current",
    "git -C $REPO branch -vv",
    "git -C $REPO branch --format='%(refname:short)'",
    "git -C $REPO branch --sort=-committerdate --format='%(refname)'",
    "git -C $REPO branch --merged origin/main",
    "git -C $REPO branch --contains HEAD",
    "git -C \"$(pwd)\" status",
    "cd $REPO && git status",
    "cd $(mktemp -d) && git log",
    "cd /a && cd b && git diff",
    "for r in a b; do git -C $r status; done",
    "git -C MIRROR status && git -C MIRROR log -1",
    "W=MIRROR; git -C $W diff",
]


@pytest.mark.parametrize("command", READ_ONLY)
def test_read_only_git_is_never_blocked(guardrail, monkeypatch, tmp_path, command):
    assert reason(guardrail, monkeypatch, tmp_path, command) is None


@pytest.mark.parametrize("command", [
    "git -C MIRROR branch topic",
    "git -C MIRROR branch --format=x topic",
    "git -C MIRROR branch --sort=refname topic",
    "git -C MIRROR branch -m old new",
    "git -C MIRROR branch --track topic origin/topic",
])
def test_branch_creation_is_still_blocked_on_a_mirror(
        guardrail, monkeypatch, tmp_path, command):
    why = reason(guardrail, monkeypatch, tmp_path, command)
    assert why and "default-branch checkout" in why


# --- scratch repos under a temp directory ------------------------------------


def test_contextless_repo_under_a_temp_dir_is_exempt(guardrail, monkeypatch, tmp_path):
    root = os.path.realpath(str(tmp_path))
    for command in ("git -C MIRROR commit -m x",
                    "cd MIRROR && git commit -m x",
                    "cd MIRROR && git commit -m x && git checkout -b topic",
                    "git -C MIRROR/sub commit -m x"):
        assert reason(guardrail, monkeypatch, tmp_path, command,
                      context=None, scratch=[root]) is None, command


def test_contextless_repo_elsewhere_is_still_a_routing_gap(
        guardrail, monkeypatch, tmp_path):
    # The last root is a string prefix of the repo path ("…/mirr" against
    # "…/mirror") without being its parent: a sibling, not an ancestor.
    for scratch in ([], ["/somewhere/else"],
                    [os.path.realpath(str(tmp_path / "mirr"))]):
        why = reason(guardrail, monkeypatch, tmp_path,
                     "git -C MIRROR commit -m x", context=None, scratch=scratch)
        assert why and "resolves to no context" in why


def test_owned_repo_under_a_temp_dir_keeps_the_mirror_rule(
        guardrail, monkeypatch, tmp_path):
    """A clone of an owned repo resolves to a context wherever it sits, so its
    default-branch checkout is still a mirror."""
    root = os.path.realpath(str(tmp_path))
    why = reason(guardrail, monkeypatch, tmp_path, "git -C MIRROR commit -m x",
                 context="personal", scratch=[root])
    assert why and "default-branch checkout" in why
    assert reason(guardrail, monkeypatch, tmp_path, "git -C WT commit -m x",
                  context="personal", scratch=[root]) is None


def test_unresolvable_target_fails_closed_before_the_scratch_exemption(
        guardrail, monkeypatch, tmp_path):
    root = os.path.realpath(str(tmp_path))
    why = reason(guardrail, monkeypatch, tmp_path, "git -C $D commit -m x",
                 context=None, scratch=[root])
    assert why and "statically" in why


def test_scratch_roots_are_exactly_tmp_var_tmp_and_tmpdir(
        guardrail, monkeypatch, tmp_path):
    fixed = {os.path.realpath("/tmp"), os.path.realpath("/var/tmp")}
    monkeypatch.setenv("TMPDIR", str(tmp_path / "custom"))
    assert guardrail.scratch_roots() == fixed | {
        os.path.realpath(str(tmp_path / "custom"))}
    monkeypatch.delenv("TMPDIR")
    assert guardrail.scratch_roots() == fixed


def test_scratch_roots_do_not_ask_tempfile(guardrail, monkeypatch):
    """tempfile.gettempdir() can raise (no usable temp dir), and a raise in
    the hook means the command is allowed."""
    def boom():
        raise FileNotFoundError("no usable temporary directory")
    monkeypatch.setattr("tempfile.gettempdir", boom)
    assert os.path.realpath("/tmp") in guardrail.scratch_roots()


# --- eos-resolve failing is not the same as "no context" ---------------------


def test_resolver_failure_never_gets_the_scratch_exemption(
        guardrail, monkeypatch, tmp_path):
    """An owned clone on main under a temp dir, with eos-resolve failing: the
    hook cannot tell it from a scratch repo, so it must not treat it as one."""
    root = os.path.realpath(str(tmp_path))

    def failing(path):
        raise guardrail.ResolverError("exit 3")

    for command in ("git -C MIRROR commit -m x", "git -C WT commit -m x"):
        why = reason(guardrail, monkeypatch, tmp_path, command,
                     context=failing, scratch=[root])
        assert why and "eos-resolve" in why, command
        assert "resolves to no context" not in why
    # ... and outside a temp dir it is still blocked, as before.
    why = reason(guardrail, monkeypatch, tmp_path, "git -C MIRROR commit -m x",
                 context=failing, scratch=[])
    assert why and "eos-resolve" in why


def fake_resolver(tmp_path, monkeypatch, guardrail, body):
    script = tmp_path / "fake-eos-resolve"
    script.write_text("#!/bin/sh\n" + body + "\n")
    script.chmod(0o755)
    monkeypatch.setattr(guardrail, "EOS", str(script))


def test_get_context_tells_unresolved_from_failed(guardrail, monkeypatch, tmp_path):
    # Resolved: exit 0 with the context.
    fake_resolver(tmp_path, monkeypatch, guardrail,
                  "echo '{\"context\": \"personal\"}'; exit 0")
    assert guardrail.get_context("/x") == "personal"
    # Genuinely unresolved: exit 1 with valid JSON and a null context.
    fake_resolver(tmp_path, monkeypatch, guardrail,
                  "echo '{\"context\": null}'; exit 1")
    assert guardrail.get_context("/x") is None
    # Failed: any other exit, or nothing parseable on stdout.
    for body in ("exit 3", "echo 'registry unreadable' >&2; exit 3",
                 "exit 1", "echo not-json; exit 0", "echo '[]'; exit 0",
                 "echo '{\"context\": null}'; exit 2"):
        fake_resolver(tmp_path, monkeypatch, guardrail, body)
        with pytest.raises(guardrail.ResolverError):
            guardrail.get_context("/x")
    monkeypatch.setattr(guardrail, "EOS", str(tmp_path / "missing"))
    with pytest.raises(guardrail.ResolverError):
        guardrail.get_context("/x")
