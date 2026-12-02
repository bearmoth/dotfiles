"""The private-vault read ACL (ADR-0008 rule 1) and the Bash heuristic that
tells a read of a private vault from a write-down into it."""

PKB = {"context": "easygo", "exposure": "org", "private": False, "path": "/vaults/pkb"}
EASYGO = {"context": "easygo", "exposure": "personal", "private": True, "path": "/vaults/easygo"}
TECH = {"context": "personal", "exposure": "personal", "private": False, "path": "/vaults/tech"}
JOURNAL = {"context": "personal", "exposure": "personal", "private": True, "path": "/vaults/journal"}


# --- reads -----------------------------------------------------------------
def test_private_read_same_context_allowed(taint_gate):
    assert taint_gate.read_decision(JOURNAL, "personal") == "allow"
    assert taint_gate.read_decision(EASYGO, "easygo") == "allow"


def test_private_read_cross_context_denied(taint_gate):
    assert taint_gate.read_decision(JOURNAL, "easygo") == "deny"
    assert taint_gate.read_decision(EASYGO, "personal") == "deny"


def test_private_read_unresolved_session_denied(taint_gate):
    assert taint_gate.read_decision(JOURNAL, None) == "deny"


def test_nonprivate_read_always_allowed(taint_gate):
    assert taint_gate.read_decision(PKB, "personal") == "allow"
    assert taint_gate.read_decision(TECH, "easygo") == "allow"


# --- directionality heuristic ----------------------------------------------
R = "/vaults/journal"


def test_write_dest_only_forms(taint_gate):
    for cmd in [
        f"echo hi > {R}/log/2026-07.md",
        f"echo hi >> {R}/log/2026-07.md",
        f"printf x | tee {R}/note.md",
        f"cp /tmp/a.md {R}/captures/a.md",
        f"mv /tmp/a.md {R}/captures/a.md",
    ]:
        assert taint_gate.mention_is_write_dest_only(cmd, R) is True, cmd


def test_read_and_ambiguous_forms_are_not_write_dest_only(taint_gate):
    for cmd in [
        f"cat {R}/diary/today.md",
        f"grep foo {R}/notes.md",
        f"cp {R}/secret.md /tmp/x.md",        # reading FROM the vault
        f"echo hi > /tmp/x && cat {R}/y.md",   # mixed: one read present
    ]:
        assert taint_gate.mention_is_write_dest_only(cmd, R) is False, cmd


def test_bash_reads_private_conservative(taint_gate):
    assert taint_gate.bash_reads_private(f"cat {R}/x.md", [R]) is True
    assert taint_gate.bash_reads_private(f"echo hi >> {R}/log.md", [R]) is False
    assert taint_gate.bash_reads_private("ls /tmp", [R]) is False


def test_the_gate_decides_bash_reads_with_bash_reads_private(taint_gate, monkeypatch):
    """evaluate() is what the hook runs; it must ask bash_reads_private, so
    the test above is a test of production behaviour."""
    asked = []

    def spy(command, roots):
        asked.append((command, list(roots)))
        return True

    monkeypatch.setattr(taint_gate, "bash_reads_private", spy)
    hit = taint_gate.evaluate("Bash", {}, "true", [JOURNAL, TECH], "easygo", "/repo")
    assert hit is JOURNAL
    assert asked == [("true", ["/vaults/journal"])]  # private vaults only
