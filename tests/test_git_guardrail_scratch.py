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
    for scratch in ([], ["/somewhere/else"],
                    [os.path.realpath(str(tmp_path / "mirror")) + "-sibling"]):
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


def test_scratch_roots_cover_tmp_and_tmpdir(guardrail, monkeypatch, tmp_path):
    monkeypatch.setenv("TMPDIR", str(tmp_path / "custom"))
    roots = guardrail.scratch_roots()
    assert os.path.realpath("/tmp") in roots
    assert os.path.realpath(str(tmp_path / "custom")) in roots
