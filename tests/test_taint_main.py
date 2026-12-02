"""The gate end to end over a fixture world: it denies a cross-context read
of a private vault and does nothing else (ADR-0008 as amended 2026-12-02)."""

import io
import json
import os
from contextlib import redirect_stdout

import pytest


def _run_main(taint_gate, monkeypatch, world, payload, tmp_path, session_ctx):
    monkeypatch.setattr(taint_gate, "get_vaults", lambda: world)
    monkeypatch.setattr(taint_gate, "get_session_context", lambda cwd: session_ctx)
    monkeypatch.setattr(taint_gate, "STATE", str(tmp_path))
    buf = io.StringIO()
    with redirect_stdout(buf):
        taint_gate.main(payload)
    out = buf.getvalue().strip()
    return json.loads(out) if out else None


def _call(tool, cwd="/repo", **tool_input):
    return {"session_id": "s", "cwd": cwd, "tool_name": tool,
            "tool_input": tool_input}


def _events(tmp_path):
    path = os.path.join(str(tmp_path), "audit.jsonl")
    if not os.path.exists(path):
        return []
    return [json.loads(l) for l in open(path)]


def _state_files(tmp_path):
    return sorted(os.listdir(str(tmp_path)))


# --- the one rule: cross-context reads of a private vault are denied ---------

DENIED = [
    ("easygo", _call("Read", file_path="/vaults/journal/diary/today.md")),
    ("easygo", _call("Grep", pattern="x", path="/vaults/journal")),
    # Grep with no path searches the cwd
    ("easygo", _call("Grep", cwd="/vaults/journal/diary", pattern="x")),
    ("easygo", _call("Glob", pattern="*.md", path="/vaults/journal/diary")),
    ("easygo", _call("Bash", command="cat /vaults/journal/diary/today.md")),
    ("easygo", _call("Bash", command="cp /vaults/journal/diary/today.md /tmp/x.md")),
    ("easygo", _call("Bash", command="rg -l foo /vaults/journal | head")),
    (None, _call("Read", file_path="/vaults/journal/diary/today.md")),  # unresolved
    ("personal", _call("Read", file_path="/vaults/easygo/dm/2026-07.md")),
]


@pytest.mark.parametrize("session_ctx,payload", DENIED)
def test_cross_context_private_read_is_denied(
        taint_gate, monkeypatch, world, tmp_path, session_ctx, payload):
    res = _run_main(taint_gate, monkeypatch, world, payload, tmp_path, session_ctx)
    out = res["hookSpecificOutput"]
    assert out["permissionDecision"] == "deny"
    assert "private vault" in out["permissionDecisionReason"]
    (ev,) = _events(tmp_path)
    assert ev["event"] == "read_deny"
    assert ev["detail"]["tool"] == payload["tool_name"]
    assert ev["detail"]["session_context"] == session_ctx


def _home_world(tmp_path, monkeypatch):
    """A world whose Journal really exists, under a fake home directory."""
    home = tmp_path / "home"
    (home / "Journal" / "diary").mkdir(parents=True)
    (home / "Journal" / "diary" / "today.md").write_text("x")
    monkeypatch.setenv("HOME", str(home))
    journal = {"context": "personal", "role": "journal", "name": "Journal",
               "exposure": "personal", "private": True,
               "path": str(home / "Journal")}
    return home, [journal]


def test_read_through_a_symlink_into_the_journal_is_denied(
        taint_gate, monkeypatch, tmp_path):
    home, world = _home_world(tmp_path, monkeypatch)
    link = tmp_path / "elsewhere"
    link.symlink_to(home / "Journal" / "diary")
    state = tmp_path / "state"
    for payload in (_call("Read", file_path=str(link / "today.md")),
                    _call("Glob", pattern="*.md", path=str(link)),
                    _call("Grep", cwd=str(link), pattern="x")):
        res = _run_main(taint_gate, monkeypatch, world, payload, state, "easygo")
        assert res["hookSpecificOutput"]["permissionDecision"] == "deny", payload


def test_tilde_path_into_the_journal_is_denied(taint_gate, monkeypatch, tmp_path):
    home, world = _home_world(tmp_path, monkeypatch)
    state = tmp_path / "state"
    for payload in (_call("Read", file_path="~/Journal/diary/today.md"),
                    _call("Grep", pattern="x", path="~/Journal"),
                    _call("Bash", command="cat ~/Journal/diary/today.md")):
        res = _run_main(taint_gate, monkeypatch, world, payload, state, "easygo")
        assert res["hookSpecificOutput"]["permissionDecision"] == "deny", payload
    # ... and the same forms are fine from the journal's own context.
    assert _run_main(taint_gate, monkeypatch, world,
                     _call("Bash", command="cat ~/Journal/diary/today.md"),
                     state, "personal") is None


def test_deny_names_the_vault(taint_gate, monkeypatch, world, tmp_path):
    res = _run_main(taint_gate, monkeypatch, world,
                    _call("Read", file_path="/vaults/journal/diary/today.md"),
                    tmp_path, "easygo")
    assert "Journal" in res["hookSpecificOutput"]["permissionDecisionReason"]
    (ev,) = _events(tmp_path)
    assert ev["detail"]["vault"] == "Journal"


# --- everything else passes, silently, and leaves no state -------------------

ALLOWED = [
    # same-context reads of a private vault
    ("personal", _call("Read", file_path="/vaults/journal/diary/today.md")),
    ("personal", _call("Bash", command="cat /vaults/journal/diary/today.md")),
    ("easygo", _call("Read", file_path="/vaults/easygo/dm/2026-07.md")),
    # reads of non-private vaults, from anywhere
    ("personal", _call("Read", file_path="/vaults/pkb/notes/x.md")),
    ("easygo", _call("Grep", pattern="x", path="/vaults/tech")),
    (None, _call("Bash", command="cat /vaults/pkb/notes/x.md")),
    # write-down into a private vault from another context is not a read
    ("easygo", _call("Write", file_path="/vaults/journal/captures/sessions/x.md")),
    ("easygo", _call("Bash", command="echo entry >> /vaults/journal/log/2026-07.md")),
    ("easygo", _call("Bash", command="cp /tmp/a.md /vaults/journal/captures/a.md")),
    # org-vault writes are no longer watched here, same- or cross-context
    ("easygo", _call("Write", file_path="/vaults/pkb/log/2026-07.md")),
    ("personal", _call("Write", file_path="/vaults/pkb/notes/x.md")),
    ("personal", _call("Edit", file_path="/vaults/pkb/notes/x.md")),
    ("personal", _call("Bash", command="echo x >> /vaults/pkb/notes/x.md")),
    # code repos are never vaults
    ("personal", _call("Write", file_path="/repo/src/main.py")),
    ("easygo", _call("Read", file_path="/repo/src/main.py")),
]


@pytest.mark.parametrize("session_ctx,payload", ALLOWED)
def test_everything_else_is_allowed_and_leaves_no_trace(
        taint_gate, monkeypatch, world, tmp_path, session_ctx, payload):
    assert _run_main(taint_gate, monkeypatch, world, payload, tmp_path, session_ctx) is None
    assert _state_files(tmp_path) == []  # no audit event, no session marker


def test_private_read_no_longer_gates_a_later_org_write(
        taint_gate, monkeypatch, world, tmp_path):
    """The retired taint backstop: a same-context private read used to mark
    the session and turn its next org write into an ask."""
    assert _run_main(taint_gate, monkeypatch, world,
                     _call("Read", file_path="/vaults/easygo/dm/2026-07.md"),
                     tmp_path, "easygo") is None
    assert _run_main(taint_gate, monkeypatch, world,
                     _call("Write", file_path="/vaults/pkb/log/2026-07.md"),
                     tmp_path, "easygo") is None
    assert _state_files(tmp_path) == []


def test_a_leftover_taint_marker_is_ignored(taint_gate, monkeypatch, world, tmp_path):
    sdir = tmp_path / "sessions" / "s"
    sdir.mkdir(parents=True)
    (sdir / "tainted").write_text(json.dumps({"detail": "/vaults/journal/x.md"}))
    assert _run_main(taint_gate, monkeypatch, world,
                     _call("Write", file_path="/vaults/pkb/notes/x.md"),
                     tmp_path, "personal") is None


def test_no_registered_vaults_is_silent(taint_gate, monkeypatch, world, tmp_path):
    assert _run_main(taint_gate, monkeypatch, [],
                     _call("Read", file_path="/x"), tmp_path, "easygo") is None
