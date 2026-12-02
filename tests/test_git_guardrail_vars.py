"""Git guardrail (ADR-0004, amended 2026-12-02): a path that reaches git
through a shell variable is resolved when the command itself pins the
variable down, and the real target is then vetted like a literal one.
Whatever the hook cannot pin down still fails closed — above all any case
where the shell could see a different (or empty) value than the hook does,
because `git -C ""` runs in the current directory."""

import os

import pytest

from test_git_guardrail_scratch import reason


# --- a pinned variable is resolved --------------------------------------------

ALLOWED_VIA_VARIABLE = [
    "W=WT; git -C $W commit -m x",
    'W=WT; git -C "$W" add -A && git -C "$W" commit -m x',
    "W=WT && cd $W && git commit -m x",
    'W=WT\ncd "$W" && git commit -m x',
    "set -e; W=WT; git -C ${W} commit -m x",
    "R=ROOT; git -C $R/wt commit -m x",
    "R=ROOT; W=$R/wt; git -C $W commit -m x",
    "export W=WT; git -C $W rebase origin/main",
    "W=WT; git -C $W switch -c topic",
    "W=SESSION; git -C $W commit -m x",
    "W=MIRROR; git -C $W pull --ff-only",
    "W=WT; (cd $W && git commit -m x)",
    "W=WT; if true; then git -C $W commit -m x; fi",
    "W=WT; for f in a b; do git -C $W add $f; done; git -C $W commit -m x",
    "W=WT; git -C $W commit -m 'costs $5'",
]


@pytest.mark.parametrize("command", ALLOWED_VIA_VARIABLE)
def test_pinned_variable_path_to_a_worktree_is_allowed(
        guardrail, monkeypatch, tmp_path, command):
    assert reason(guardrail, monkeypatch, tmp_path, command) is None


MIRROR_VIA_VARIABLE = [
    "W=MIRROR; git -C $W commit -m x",
    'W=MIRROR; git -C "$W" commit -m x',
    "W=MIRROR && cd $W && git commit -m x",
    "R=ROOT; git -C $R/mirror commit -m x",
    "R=ROOT; W=$R/mirror; cd ${W} && git merge feature",
    "export W=MIRROR; git -C $W pull",
    "W=MIRROR; git -C $W checkout -b topic",
    "W=MIRROR; (cd $W && git commit -m x)",
]


@pytest.mark.parametrize("command", MIRROR_VIA_VARIABLE)
def test_pinned_variable_path_to_a_mirror_is_blocked_by_the_mirror_rule(
        guardrail, monkeypatch, tmp_path, command):
    why = reason(guardrail, monkeypatch, tmp_path, command)
    assert why and "default-branch checkout" in why
    assert "statically" not in why


# --- anything else fails closed -----------------------------------------------

UNPINNED = [
    # the value comes from somewhere the hook cannot see
    "git -C $W commit -m x",
    "W=$(pwd); git -C $W commit -m x",
    "W=`pwd`; git -C $W commit -m x",
    "W=$OTHER/wt; git -C $W commit -m x",
    "W=WT; git -C ${W:-MIRROR} commit -m x",
    "W=; git -C $W commit -m x",
    # more than one value over the life of the command
    "W=WT; W=MIRROR; git -C $W commit -m x",
    "W=WT; git -C $W commit -m x; W=MIRROR",
    "W=WT; W+=/../mirror; git -C $W commit -m x",
    "git -C $W commit -m x; W=WT",
    "cd $W && git commit -m x; W=WT",
    "for W in WT MIRROR; do git -C $W commit -m x; done",
    "W=WT; for W in MIRROR; do git -C $W commit -m x; done",
    "W=WT; for i in 1 2; do (git -C $W commit -m x); W=MIRROR; done",
    "W=WT; f() ( git -C $W commit -m x ); W=MIRROR; f",
    "f() { W=MIRROR; }; W=WT; f; git -C $W commit -m x",
    # set by something other than a plain assignment
    "W=WT; read W; git -C $W commit -m x",
    "W=WT; unset W; git -C $W commit -m x",
    "W=WT; mapfile -t W < list; git -C $W commit -m x",
    "W=WT; printf -v W %s MIRROR; git -C $W commit -m x",
    "W=WT; eval 'W=MIRROR'; git -C $W commit -m x",
    'W=WT; eval "$(echo W=MIRROR)"; git -C $W commit -m x',
    "eval 'W=WT'; git -C $W commit -m x",
    "W=WT; export $(cat .env); git -C $W commit -m x",
    "W=WT; . ./env.sh; git -C $W commit -m x",
    "W=WT; source env.sh; git -C $W commit -m x",
    "source env.sh; W=WT; git -C $W commit -m x",
    # the assignment may not run, or runs somewhere else: the shell would
    # see an empty $W and git would run in the current directory
    "[ -d WT ] && W=WT; git -C \"$W\" commit -m x",
    "[ -d WT ] || W=WT; git -C \"$W\" commit -m x",
    "if [ -d WT ]; then W=WT; fi; git -C \"$W\" commit -m x",
    "if [ -d WT ]; then\n  W=WT\nfi\ngit -C \"$W\" commit -m x",
    "case $x in a) W=WT;; esac; git -C \"$W\" commit -m x",
    "while false; do W=WT; done; git -C \"$W\" commit -m x",
    "true && { W=WT; }; git -C \"$W\" commit -m x",
    "(true) && W=WT; git -C \"$W\" commit -m x",
    "W=WT & git -C \"$W\" commit -m x",
    "W=WT | cat; git -C \"$W\" commit -m x",
    "(W=WT); git -C $W commit -m x",
    "x=$(W=WT); git -C $W commit -m x",
    "W=WT git -C $W commit -m x",
    "W=WT; bash -c 'git -C \"$W\" commit -m x'",
    "W=WT; sh -c \"git -C \\$W commit -m x\"",
    "export W=WT; bash -c 'git -C $W commit -m x'",
    "W=WT; bash <<'EOF'\ngit -C \"$W\" commit -m x\nEOF",
    # the shell would not expand it the way it reads
    "W='WT MIRROR'; git -C $W commit -m x",
    "W=ROOT/*; git -C $W commit -m x",
    "IFS=/; W=WT; git -C $W commit -m x",
    "W=WT; git -C '$W' commit -m x",
    "W=WT; git -C \\$W commit -m x",
    "X=WT; W='$X'; git -C \"$W\" commit -m x",
]


@pytest.mark.parametrize("command", UNPINNED)
def test_unpinned_variable_fails_closed(guardrail, monkeypatch, tmp_path, command):
    why = reason(guardrail, monkeypatch, tmp_path, command)
    assert why and "statically" in why and "git -C" in why


def test_child_shell_pins_its_own_variables(guardrail, monkeypatch, tmp_path):
    assert reason(guardrail, monkeypatch, tmp_path,
                  "bash -c 'W=WT; git -C $W commit -m x'") is None
    why = reason(guardrail, monkeypatch, tmp_path,
                 "bash -c 'W=MIRROR; git -C $W commit -m x'")
    assert why and "default-branch checkout" in why


def test_deny_message_shows_the_word_as_typed(guardrail, monkeypatch, tmp_path):
    why = reason(guardrail, monkeypatch, tmp_path, "git -C '$W' commit -m x")
    assert "`git -C $W`" in why and "\x00" not in why


def test_static_path_substitutes_known_variables_only(guardrail):
    sp = guardrail.static_path
    env = {"W": "/abs/wt", "REL": "sub/dir", "GONE": None, "T": "~/repo"}
    assert sp("$W", "/base", env) == os.path.realpath("/abs/wt")
    assert sp("${W}/x", "/base", env) == os.path.realpath("/abs/wt/x")
    assert sp("$REL", "/base", env) == os.path.realpath("/base/sub/dir")
    assert sp("$T/x", "/base", env) == os.path.realpath(
        os.path.join(os.path.expanduser("~"), "repo/x"))
    assert sp("$GONE", "/base", env) is None
    assert sp("$NOPE", "/base", env) is None
    assert sp("$Wx", "/base", env) is None  # a different variable name
    assert sp("$W", "/base") is None
