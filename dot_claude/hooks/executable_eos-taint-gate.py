#!/usr/bin/env python3
"""PreToolUse private-vault read gate (ADR-0008 rule 1, as amended
2026-12-02; wayfinder #11/#14/#23/#25).

One rule: a `private: true` vault is readable only from a session in that
vault's own context. A read from any other session (or from one whose
context is unresolved) is hard-denied. In practice this is what stops a
non-personal session reading the private Journal.

- Structured reads (Read, Grep, Glob) are checked by path.
- A Bash command that mentions a private vault path counts as a read unless
  every mention is recognisably a write destination (the target of `>`,
  `>>`, `tee`, or the trailing argument of cp/mv/rsync/install), so a
  write-down into the vault is never mistaken for a read. Ambiguous forms
  count as reads.
- Same-context reads, reads of non-private vaults, every write, and code
  repos are untouched.

The file keeps its old name. The session-taint machinery it once carried
(the taint marker, the ask on org writes from a tainted session, the
cross-context org-write audit event and the read-only Bash classification
that served them) was removed on 2026-12-02; exposure of org vaults is gated
at push time by eos-push-gate.

Fails soft: any internal error allows the call (a crashed guardrail must not
brick every tool), logging to stderr.
"""

import json
import os
import re
import subprocess
import sys
import time

EOS = os.path.expanduser("~/.local/bin/eos-resolve")
STATE = os.path.expanduser(os.environ.get("EOS_STATE", "~/.local/state/engineering-os"))

READ_TOOLS = {"Read", "Grep", "Glob"}


def audit(event, session_id, detail):
    try:
        os.makedirs(STATE, exist_ok=True)
        with open(os.path.join(STATE, "audit.jsonl"), "a") as f:
            f.write(
                json.dumps(
                    {
                        "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                        "session": session_id,
                        "event": event,
                        "detail": detail,
                    }
                )
                + "\n"
            )
    except OSError:
        pass


def issue_breadcrumb(hook, session, err, severity="friction"):
    """A hook crash is the only eos defect a hook can honestly self-report
    (ADR-0007): fail-open would otherwise swallow it silently. Drop one
    sighting into the same backlog inbox the `/eos-issue` command writes,
    once per session so a persistently-crashing hook nudges without flooding.
    Must never raise — it runs inside the fail-open handler."""
    try:
        sdir = os.path.join(STATE, "sessions", session)
        marker = os.path.join(sdir, f"issue-{hook}")
        if os.path.exists(marker):
            return
        os.makedirs(STATE, exist_ok=True)  # first-writer-creates
        with open(os.path.join(STATE, "eos-issues.jsonl"), "a", encoding="utf-8") as f:
            f.write(
                json.dumps(
                    {
                        "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                        "source": f"hook:{hook}",
                        "component": f"{hook} hook",
                        "severity": severity,
                        "summary": f"{hook} hook raised and failed open: {err}",
                        "session": session,
                    }
                )
                + "\n"
            )
        os.makedirs(sdir, exist_ok=True)
        open(marker, "w").close()
    except Exception:
        pass


# ---------------------------------------------------- injectable I/O -------
# The hook's two facts about the world each come from one eos-resolve call;
# isolating them here lets tests drive main() over a fixture world with no
# subprocess/registry coupling.


def get_vaults():
    """All registered vaults with context/exposure/private/path. Injectable."""
    r = subprocess.run(
        [EOS, "vaults", "--json"], capture_output=True, text=True, timeout=15
    )
    if r.returncode != 0:
        return []
    try:
        return json.loads(r.stdout)
    except ValueError:
        return []


def get_session_context(cwd):
    """Owning context of the session cwd (None if unresolved). Injectable."""
    r = subprocess.run(
        [EOS, "context", "--json", cwd], capture_output=True, text=True, timeout=15
    )
    try:
        return json.loads(r.stdout).get("context")
    except ValueError:
        return None


def read_targets(tool, ti, cwd):
    if tool not in READ_TOOLS:
        return []
    paths = [ti[k] for k in ("file_path", "path", "notebook_path") if ti.get(k)]
    if tool == "Grep" and ti.get("path") is None:
        paths.append(cwd)
    return [os.path.realpath(os.path.expanduser(p)) for p in paths]


def under(path, roots):
    return any(path == r or path.startswith(r + os.sep) for r in roots)


# ------------------------------------------------------- pure decisions ----
# The read ACL is stateless: a function of (session context, vault context,
# private). These functions take a fully-resolved world and never do I/O, so
# the whole allow/deny matrix is unit-testable.


def is_private(vault):
    return bool(vault.get("private"))


def vault_for_path(path, vaults):
    """The registered vault whose root contains `path`, or None."""
    for v in vaults:
        root = v.get("path")
        if root and under(path, [os.path.realpath(root)]):
            return v
    return None


def read_decision(vault, session_context):
    """Rule 1 (ADR-0008): a private vault is readable only from its own
    context. Cross-context private read -> "deny"; anything else -> "allow".
    Unresolved session context matches no vault, so private reads there deny
    (conservative, no fallback context)."""
    if is_private(vault) and vault.get("context") != session_context:
        return "deny"
    return "allow"


# Redirection (`>`/`>>`/`tee`, optionally with flags) immediately before a
# path makes that path a write destination.
_REDIR_BEFORE = re.compile(r"(>>?|\btee\b)\s*(?:-\S+\s+)*$")
# cp/mv/rsync/install anywhere earlier => a trailing path arg is a destination.
_COPY_CMD = re.compile(r"\b(cp|mv|rsync|install)\b")


def _path_forms(root):
    home = os.path.expanduser("~")
    return {root, root.replace(home, "~")}


def mention_is_write_dest_only(command, root):
    """True iff EVERY occurrence of the vault path in `command` is a write
    destination (target of >/>>/tee, or the trailing arg of cp/mv/rsync/
    install). Any read-position or ambiguous occurrence -> False, so the
    caller treats the command as a read. Crude, in the safe direction
    (ADR-0008)."""
    seen = False
    for form in _path_forms(root):
        start = 0
        while True:
            i = command.find(form, start)
            if i < 0:
                break
            seen = True
            before = command[:i]
            after = command[i + len(form):]
            # The vault path is a whole token (root + trailing subpath); consume
            # the rest of it before deciding what follows.
            tok_rest = re.match(r"[^\s|;&<>]*", after).group(0)
            after_token = after[len(tok_rest):]
            terminal = after_token.strip() == "" or after_token.lstrip().startswith(("|", ";", "&", ">"))
            redir = bool(_REDIR_BEFORE.search(before))
            copy_dest = bool(_COPY_CMD.search(before)) and terminal and ">" not in after_token
            if not (redir or copy_dest):
                return False
            start = i + len(form)
    return seen  # True only if >=1 mention existed and all were destinations


def bash_reads_private(command, private_roots):
    """A private vault path mentioned in any non-write-destination position
    means the session read it (conservative: ambiguous counts as a read)."""
    for root in private_roots:
        if any(f in command for f in _path_forms(root)) and not mention_is_write_dest_only(command, root):
            return True
    return False


def _deny_reason(vault):
    return (
        f"Cross-context read blocked (ADR-0008): {vault.get('name', 'this vault')} "
        f"is a private vault owned by the '{vault.get('context')}' context and "
        "this session is elsewhere. It is not readable here — ask Phil to paste "
        "in anything you need from it."
    )


def evaluate(tool, ti, command, vaults, session_context, cwd):
    """Pure decision over a fixed world: the private vault this call would
    read from outside its context, or None when the call is allowed."""
    for p in read_targets(tool, ti, cwd):
        v = vault_for_path(p, vaults)
        if v and read_decision(v, session_context) == "deny":
            return v

    if tool == "Bash" and command:
        for v in vaults:
            root = v.get("path")
            if not (root and is_private(v)):
                continue
            root = os.path.realpath(root)
            mentioned = any(f in command for f in _path_forms(root))
            # a read (or ambiguous) mention of a private vault
            if (mentioned and not mention_is_write_dest_only(command, root)
                    and read_decision(v, session_context) == "deny"):
                return v
    return None


def _emit(decision, reason):
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": decision,
        "permissionDecisionReason": reason,
    }}))


def main(data):
    tool = data.get("tool_name", "")
    ti = data.get("tool_input") or {}
    session = data.get("session_id", "unknown")
    cwd = data.get("cwd") or os.getcwd()

    vaults = get_vaults()
    if not vaults:
        return
    session_context = get_session_context(cwd)

    command = ti.get("command", "") if tool == "Bash" else ""
    vault = evaluate(tool, ti, command, vaults, session_context, cwd)
    if vault:
        audit("read_deny", session, {
            "tool": tool,
            "vault": vault.get("name"),
            "session_context": session_context,
        })
        _emit("deny", _deny_reason(vault))


if __name__ == "__main__":
    session = "unknown"
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        session = payload.get("session_id", "unknown")
        main(payload)
    except Exception as e:  # fail open, never brick tool calls
        print(f"eos-taint-gate: {e}", file=sys.stderr)
        issue_breadcrumb("eos-taint-gate", session, str(e), severity="blocking")
        sys.exit(0)
