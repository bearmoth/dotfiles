#!/usr/bin/env python3
"""PreToolUse git guardrail (ADR-0004, wayfinder #13/#23).

Mutating git commands (commit, pull, merge, rebase, branch creation) are
blocked when the target working tree is a *repo's* default-branch checkout
that isn't the session's own workspace root. Local main is a read-only
mirror; work happens on worktrees cut from origin. The one carve-out on a
mirror is a fast-forward-only sync from origin: `git pull --ff-only` and
`git merge --ff-only <origin/default>` land no local work.

Load-bearing carve-outs:
- The session's own workspace root is exempt (a session started in a
  checkout owns it — this dotfiles repo commits on main legitimately).
- Vaults are exempt entirely (vault != repo; commit-on-main is their
  designed write path; their safety regime is ADR-0002/0005).
- A repo resolving to NO context is blocked loudly — a routing gap
  surfacing itself, never a silent pass — unless it sits under a temp
  directory (/tmp, $TMPDIR): that is a scratch repo, and it is exempt. A
  repo under a temp directory that DOES resolve to a context (a clone of an
  owned repo) keeps the default-branch rule.

The command is parsed into simple commands (quotes, heredocs, `$(...)`,
`&&`/`;`/`|` chains, `bash -c`) and only a segment that actually runs git is
inspected, so words inside another program's quoted arguments never match.

Target resolution: explicit `git -C <path>` wins; else a `cd`/`pushd` that
precedes the mutating git command in a compound command (`cd X && git ...`)
resolves the target to X — the bypass this closes is `cd /other/repo &&
git merge` slipping past as the session cwd. Quoted paths, `~`, and
$HOME/${HOME} resolve statically. So does a shell variable the command pins
down itself (`W=/abs/path; git -C "$W" commit`): assigned exactly once, to a
literal, by a plain unconditional statement at the top level of the command,
before it is used. The hook substitutes the value and vets the real target.
Anything else it cannot resolve statically FAILS CLOSED for mutating
commands, with a rephrase hint (`git -C`): a variable from the environment;
one assigned twice, conditionally, inside a block, a subshell or a function,
or by for/read/eval/source; one used in a child shell (`bash -c`);
substitutions; multiple cd hops. The point of the strictness: if the hook's
value could differ from the shell's, the shell may see an empty variable,
and `git -C ""` runs in the current directory. Non-mutating commands
(status, log, diff, rev-parse, ls-remote, worktree list, listing forms of
branch, ...) are never inspected, whatever their path.

Fails soft on internal errors (never bricks Bash), but denials themselves
are deterministic.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import time

EOS = os.path.expanduser("~/.local/bin/eos-resolve")
STATE = os.path.expanduser(os.environ.get("EOS_STATE", "~/.local/state/engineering-os"))

# `git branch` forms that never create a branch: deletes and listings. The
# last five imply --list (git-branch(1)), so the word after them is a commit
# to filter by, not a new branch name.
BRANCH_READONLY_RE = re.compile(
    r"-d|-D|--delete|--list|-l\b|--show-current|-a\b|--all|-r\b|-v"
    r"|--contains|--no-contains|--merged|--no-merged|--points-at"
)
# Output-shaping flags: read-only only when no branch name follows.
BRANCH_LISTING_FLAG_RE = re.compile(r"--(format|sort)=")
ASSIGN_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\+?=")
# Marks a `$` the shell takes literally (single-quoted or backslashed), so
# it is never read as an expansion.
LIT = "\x00"
VAR_RE = re.compile(
    r"(?<!\x00)\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))")
# Builtins that take NAME=value words and set shell variables.
ASSIGNERS = {"export", "readonly", "local", "declare", "typeset"}
# Builtins whose (non-flag) words name variables they set or clear.
NAME_SETTERS = {"read", "unset", "mapfile", "readarray", "getopts"}
# Words that open and close a block whose body may not run, or may run more
# than once.
BLOCK_OPEN = {"if", "while", "until", "for", "select", "case", "{"}
BLOCK_CLOSE = {"fi", "done", "esac", "}"}
IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_-]*$")
REMOTE_NAME_RE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*$")
# Words that may precede the real program in a simple command.
KEYWORDS = {"if", "then", "else", "elif", "while", "until", "do", "!", "{", "}",
            "time", "builtin", "coproc"}
# Programs that run another program given later in their argument list.
WRAPPERS = {"command", "exec", "env", "nohup", "nice", "sudo", "doas", "xargs",
            "timeout"}
SHELLS = {"bash", "sh", "zsh", "dash", "ksh"}
# Flags a fast-forward sync may carry; anything else is treated as mutating
# (git abbreviates long options, so an allowlist is the only safe form).
FF_SAFE_FLAGS = {"--ff-only", "-q", "--quiet", "-v", "--verbose", "--autostash",
                 "--no-autostash", "--no-edit", "--stat", "--no-stat", "-n",
                 "--progress", "--no-progress", "--prune", "--tags", "--no-tags",
                 "--all", "-p", "--verify-signatures", "--no-verify-signatures"}
# git global options that consume the next word.
GIT_OPTS_WITH_ARG = {"-c", "--git-dir", "--work-tree", "--namespace",
                     "--super-prefix", "--config-env"}
# A dynamic word keeps a literal `$` so static_path() refuses to resolve it.
DYNAMIC = "$(...)"


class Invocation(object):
    """One git command found in a shell command string."""

    def __init__(self, sub, args, c_paths, cds, env=None):
        self.sub = sub
        self.args = args
        self.c_paths = c_paths  # raw `git -C` words, in order
        self.cds = cds  # raw cd/pushd words that precede it in scope
        # Variables of the shell that runs it: name -> literal value, or None
        # when not statically known. The shell's own table, not a copy, so an
        # assignment after this command still un-knows the variable.
        self.env = {} if env is None else env


class Shell(object):
    """What is statically known about the variables of one shell process."""

    def __init__(self):
        self.env = {}  # name -> literal value, or None when not known
        self.depth = 0  # open if/for/while/case/{ blocks
        self.blind = False  # something unseeable ran (source, dynamic eval)

    def forget_all(self):
        self.blind = True
        for name in self.env:
            self.env[name] = None


def _read_heredoc_body(s, i, delim, strip_tabs):
    """(body, index after the terminator line) for a heredoc whose body
    starts at s[i]."""
    n = len(s)
    start = i
    while i < n:
        j = s.find("\n", i)
        line_end = n if j == -1 else j
        line = s[i:line_end]
        if strip_tabs:
            line = line.lstrip("\t")
        if line == delim:
            return s[start:i], (n if j == -1 else j + 1)
        i = n if j == -1 else j + 1
    return s[start:], n


def _skip_backticks(s, i):
    """Index of the backtick closing the one at s[i] (len(s) if unclosed)."""
    n = len(s)
    j = i + 1
    while j < n and s[j] != "`":
        j += 2 if s[j] == "\\" else 1
    return min(j, n)


def _parse(s, i, cds, shell, out, sub, nested=False):
    """Walk shell text from s[i], appending an Invocation to `out` for every
    simple command that runs git. `cds` is the cd/pushd list of the current
    scope (subshells and substitutions get a copy). `shell` is the variable
    state of the shell process running this text; `nested` is set inside a
    subshell, a substitution or an eval, where an assignment is never taken
    as known. Returns the index after the closing paren when `sub`, else
    len(s)."""
    n = len(s)
    words = []
    cur = None
    pending = []  # heredocs whose bodies follow the next newline
    prev = [None]  # the operator before the current simple command

    def flush_word():
        nonlocal cur
        if cur is not None:
            words.append("".join(cur))
            cur = None

    def end_segment(term=None):
        flush_word()
        if words:
            # A plain statement: starts a list (not after && || | &) and is
            # not itself piped or backgrounded, so it always runs, here.
            plain = (not nested and prev[0] in (None, ";", "\n")
                     and term in (None, ";", "\n", "&&"))
            is_shell = _handle(list(words), cds, shell, out, plain)
            for p in pending:
                if "shell" not in p:
                    p["shell"] = is_shell
                    p["cds"] = list(cds)
            del words[:]
            prev[0] = term
        elif term != "\n":
            prev[0] = term

    def append(text):
        nonlocal cur
        if cur is None:
            cur = []
        cur.append(text)

    def substitution(j):
        return _parse(s, j, list(cds), shell, out, True, True)

    def backticks(j):
        end = _skip_backticks(s, j)
        _parse(s[j + 1:end], 0, list(cds), shell, out, False, True)
        return end + 1

    while i < n:
        c = s[i]
        if c in " \t":
            flush_word()
            i += 1
        elif c == "\n":
            end_segment("\n")
            i += 1
            for p in pending:
                body, i = _read_heredoc_body(s, i, p["delim"], p["strip"])
                if p.get("shell"):
                    _parse(body, 0, p["cds"], Shell(), out, False)
            del pending[:]
        elif c == "\\":
            if i + 1 < n and s[i + 1] == "\n":
                i += 2
            else:
                if i + 1 < n:
                    append(_literal(s[i + 1]))
                i += 2
        elif c == "#" and cur is None:
            while i < n and s[i] != "\n":
                i += 1
        elif c in ";|":
            op = c * 2 if s.startswith(c, i + 1) else c
            end_segment(op)
            i += len(op)
        elif c == "&":
            before = s[i - 1] if i else ""
            if before in "<>" or (i + 1 < n and s[i + 1] == ">"):
                append(c)
                i += 1
            else:
                op = "&&" if s.startswith("&", i + 1) else "&"
                end_segment(op)
                i += len(op)
        elif c == "<" and s.startswith("<<", i) and not s.startswith("<<<", i):
            i += 2
            strip = i < n and s[i] == "-"
            if strip:
                i += 1
            while i < n and s[i] in " \t":
                i += 1
            delim = []
            while i < n and s[i] not in " \t\n;|&()<>":
                if s[i] in "\"'":
                    j = s.find(s[i], i + 1)
                    j = n if j == -1 else j
                    delim.append(s[i + 1:j])
                    i = j + 1
                else:
                    delim.append(s[i])
                    i += 1
            pending.append({"delim": "".join(delim), "strip": strip})
        elif c == "(":
            if cur is not None and s.startswith(")", i + 1) and IDENT_RE.match("".join(cur)):
                cur = None  # function definition `name()`
                del words[:]
                i += 2
            else:
                i = substitution(i + 1)
                if cur is not None:
                    append(DYNAMIC)
        elif c == ")":
            end_segment(")")
            i += 1
            if sub:
                return i
        elif c == "$" and s.startswith("(", i + 1):
            i = substitution(i + 2)
            append(DYNAMIC)
        elif c == "`":
            i = backticks(i)
            append(DYNAMIC)
        elif c == "'":
            j = s.find("'", i + 1)
            j = n if j == -1 else j
            append(_literal(s[i + 1:j]))
            i = j + 1
        elif c == '"':
            append("")
            i += 1
            while i < n and s[i] != '"':
                if s[i] == "\\" and i + 1 < n:
                    append(_literal(s[i + 1]))
                    i += 2
                elif s[i] == "$" and s.startswith("(", i + 1):
                    i = substitution(i + 2)
                    append(DYNAMIC)
                elif s[i] == "`":
                    i = backticks(i)
                    append(DYNAMIC)
                else:
                    append(s[i])
                    i += 1
            i += 1
        else:
            append(c)
            i += 1
    end_segment()
    return n


def _literal(text):
    """Quoted text, with each `$` marked as not an expansion."""
    return text.replace("$", LIT + "$")


def expand_vars(text, env):
    """`text` with $HOME and every variable known in `env` substituted; None
    when it uses a variable whose value is not statically known. Other `$`
    forms ($(...), $1, ${X:-y}) are left in place for the caller to reject."""
    home = os.path.expanduser("~")

    def value(m):
        name = m.group(1) or m.group(2)
        if name == "HOME":
            return home
        v = env.get(name)
        if v is None:
            raise KeyError(name)
        return v

    try:
        return VAR_RE.sub(value, text)
    except KeyError:
        return None


def _use(word, env):
    """Note a word the shell will expand here. A variable used before the
    command assigns it gets its value from somewhere the hook cannot see, so
    it is marked unknown, and a later assignment does not make it known."""
    for m in VAR_RE.finditer(word):
        name = m.group(1) or m.group(2)
        if name != "HOME":
            env.setdefault(name, None)


def _dynamic(word):
    """Whether the shell would expand anything in `word`."""
    return bool(re.search(r"(?<!\x00)\$|`", word))


def _assign(word, shell, pinned):
    """Record `NAME=value`. The variable becomes known only when `pinned`
    (a plain statement outside every block), this is its first mention in the
    shell, and the value is a literal: no substitution, no unknown variable,
    nothing the shell would split or glob."""
    name, value = word.split("=", 1)
    env = shell.env
    appended = name.endswith("+")
    name = name.rstrip("+")
    if name == "IFS":
        shell.forget_all()  # changes how every unquoted expansion splits
    if appended or not pinned or shell.blind or name in env:
        env[name] = None
        return
    _use(value, env)
    value = expand_vars(value, env)
    if not value or LIT in value or re.search(r"[$`(\s*?\[]", value):
        value = None
    env[name] = value


def _handle(words, cds, shell, out, plain=False):
    """Inspect one simple command. `plain` says it is an unconditional
    statement of its list. Returns True when it is a shell that may read its
    script from a heredoc."""
    env = shell.env
    k = 0
    while k < len(words) and (ASSIGN_RE.match(words[k]) or words[k] in KEYWORDS):
        if words[k] in BLOCK_OPEN:
            shell.depth += 1
        elif words[k] in BLOCK_CLOSE:
            shell.depth = max(0, shell.depth - 1)
        k += 1
    pinned = plain and shell.depth == 0 and not any(w in KEYWORDS for w in words[:k])
    if k >= len(words):
        # Assignments with no command set shell variables. (In front of a
        # command they only reach that command's environment.)
        for w in words:
            if ASSIGN_RE.match(w):
                _assign(w, shell, pinned)
        return False
    prog = os.path.basename(words[k])
    rest = words[k + 1:]
    if prog in BLOCK_OPEN:
        shell.depth += 1
    elif prog in BLOCK_CLOSE:
        shell.depth = max(0, shell.depth - 1)
    if prog in WRAPPERS:
        for j, w in enumerate(rest):
            if os.path.basename(w) == "git":
                _record_git(rest[j + 1:], cds, env, out)
                break
    elif prog in ("cd", "pushd"):
        args = [w for w in rest if not (w.startswith("-") and w != "-")]
        cds.append(args[0] if args else "")
        _use(cds[-1], env)
    elif prog == "git":
        _record_git(rest, cds, env, out)
    elif prog in ASSIGNERS:
        if any(_dynamic(w) and not ASSIGN_RE.match(w) for w in rest):
            shell.forget_all()  # `export $(cat .env)`: names unknown
        for w in rest:
            if ASSIGN_RE.match(w):
                _assign(w, shell, pinned)
    elif prog in ("for", "select") and rest:
        env[rest[0]] = None  # loop variable: a different value each pass
    elif prog in NAME_SETTERS:
        for w in rest:
            if not w.startswith("-"):
                env[w] = None
    elif prog == "printf" and "-v" in rest[:-1]:
        env[rest[rest.index("-v") + 1]] = None
    elif prog in ("source", "."):
        shell.forget_all()  # the sourced file may set anything
    elif prog == "eval":
        # Runs in this shell. What it assigns is never taken as known, and
        # if its text is built at run time nothing is.
        if any(_dynamic(w) for w in rest):
            shell.forget_all()
        _parse(" ".join(rest).replace(LIT, ""), 0, list(cds), shell, out,
               False, True)
    elif prog in SHELLS:
        for j, w in enumerate(rest):
            if re.match(r"-[a-zA-Z]*c[a-zA-Z]*$", w) and j + 1 < len(rest):
                # A child process: it starts with none of this shell's
                # unexported variables, so with nothing known.
                _parse(rest[j + 1].replace(LIT, ""), 0, list(cds), Shell(),
                       out, False)
                return False
        return True
    return False


def _record_git(args, cds, env, out):
    c_paths = []
    j = 0
    while j < len(args):
        a = args[j]
        if a == "-C":
            c_paths.append(args[j + 1] if j + 1 < len(args) else "")
            _use(c_paths[-1], env)
            j += 2
        elif a in GIT_OPTS_WITH_ARG:
            j += 2
        elif a.startswith("-"):
            j += 1
        else:
            break
    if j < len(args):
        out.append(Invocation(args[j], args[j + 1:], c_paths, list(cds), env))


def find_git_invocations(command):
    out = []
    _parse(command, 0, [], Shell(), out, False)
    return out


def classify(inv):
    """None (not guarded), "mutating", or "ff-sync" (a fast-forward-only
    pull/merge, allowed on a mirror when it only syncs from origin)."""
    sub, args = inv.sub, inv.args
    if sub in ("commit", "rebase"):
        return "mutating"
    if sub == "checkout":
        return "mutating" if args[:1] in (["-b"], ["-B"]) else None
    if sub == "switch":
        creating = ("-c", "-C", "--create", "--force-create")
        return "mutating" if args[:1] and args[0] in creating else None
    if sub == "branch":
        if not args or BRANCH_READONLY_RE.match(args[0]):
            return None
        if all(BRANCH_LISTING_FLAG_RE.match(a) for a in args):
            return None  # `git branch --format=...`: a listing, no name given
        return "mutating"
    if sub in ("pull", "merge"):
        flags = [a for a in args if a.startswith("-")]
        if "--ff-only" in flags and all(f in FF_SAFE_FLAGS for f in flags):
            return "ff-sync"
        return "mutating"
    return None


def ff_sync_allowed(inv, default):
    """Whether an "ff-sync" invocation only brings origin's work onto the
    mirror: a named remote for pull, a remote-tracking ref for merge."""
    positionals = [a for a in inv.args if not a.startswith("-")]
    if inv.sub == "pull":
        remote = positionals[0] if positionals else None
        return remote is None or (remote != "." and bool(REMOTE_NAME_RE.match(remote)))
    refs = {"origin/%s" % default, "refs/remotes/origin/%s" % default,
            "@{u}", "@{upstream}", "FETCH_HEAD"}
    return len(positionals) == 1 and positionals[0] in refs


def static_path(raw, base, env=None):
    """Statically resolve a shell path token (quote-stripping, ~, $HOME, and
    the variables known in `env`); None when it needs shell evaluation (any
    other variable, substitutions)."""
    p = (raw or "").strip()
    if len(p) >= 2 and p[0] == p[-1] and p[0] in "\"'":
        p = p[1:-1]
    if not p:
        return os.path.realpath(os.path.expanduser("~"))  # bare `cd`
    if LIT in p:
        return None  # a literal `$` in the path: not worth guessing at
    p = expand_vars(p, env or {})
    if p is None or re.search(r"[$`]", p) or "(" in p or p == "-":
        return None
    p = os.path.expanduser(p)
    if not os.path.isabs(p):
        p = os.path.join(base, p)
    return os.path.realpath(p)


HOW_TO = (
    " Rephrase with an explicit static path — `git -C <absolute-path> ...` "
    "with no substitutions — so the guardrail can vet the target (ADR-0004). "
    "A shell variable is resolved only when this same command sets it once, "
    "as a plain `NAME=/literal/path` statement at the top level, before "
    "using it."
)


def resolve_invocation(inv, cwd):
    """(target_path, deny_reason) for one guarded invocation. Exactly one of
    the pair is None. A cd/pushd before the git command rebases the working
    directory; each `git -C` then composes onto it. Anything not statically
    resolvable fails closed — deny_reason explains and points at `git -C`."""
    base = cwd
    if len(inv.cds) > 1:
        return None, (
            "Git guardrail (ADR-0004): this mutating git command follows "
            "multiple cd/pushd steps, which the guardrail cannot statically "
            "resolve, so it is blocked (fail closed)." + HOW_TO
        )
    if inv.cds:
        p = static_path(inv.cds[0], cwd, inv.env)
        if p is None:
            return None, (
                "Git guardrail (ADR-0004): this mutating git command follows "
                "`cd %s`, whose path cannot be statically resolved "
                "(variables/subshells), so it is blocked (fail closed)."
                % inv.cds[0].replace(LIT, "") + HOW_TO
            )
        base = p
    for raw in inv.c_paths:
        p = static_path(raw, base, inv.env)
        if p is None:
            return None, (
                "Git guardrail (ADR-0004): the `git -C %s` path cannot be "
                "statically resolved (variables/subshells), so this mutating "
                "command is blocked (fail closed)." % raw.replace(LIT, "") + HOW_TO
            )
        base = p
    return os.path.realpath(base), None


def resolve_target(command, cwd):
    """resolve_invocation for the first guarded git command in `command`
    (the session cwd when there is none)."""
    for inv in find_git_invocations(command):
        if classify(inv):
            return resolve_invocation(inv, cwd)
    return os.path.realpath(cwd), None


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


def git(args, cwd=None):
    try:
        r = subprocess.run(
            ["git", *args], cwd=cwd, capture_output=True, text=True, timeout=10
        )
        return r.stdout.strip() if r.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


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


def deny(reason, session, detail):
    audit("guardrail_block", session, detail)
    print(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": reason,
                }
            }
        )
    )


def get_vaults():
    """Registered vaults, as `eos-resolve vaults --json`. Injectable."""
    try:
        return json.loads(
            subprocess.run(
                [EOS, "vaults", "--json"], capture_output=True, text=True, timeout=15
            ).stdout
        )
    except (ValueError, OSError):
        return []


def get_context(path):
    """Owning context of `path` (None if unresolved). Injectable."""
    try:
        r = subprocess.run(
            [EOS, "context", "--json", path], capture_output=True, text=True, timeout=15
        )
        return json.loads(r.stdout).get("context")
    except (ValueError, OSError, subprocess.TimeoutExpired):
        return None


def scratch_roots():
    """Temp directories, where a repo with no context is a throwaway rather
    than a routing gap. Injectable."""
    roots = {"/tmp", "/var/tmp", tempfile.gettempdir()}
    if os.environ.get("TMPDIR"):
        roots.add(os.environ["TMPDIR"])
    return {os.path.realpath(r) for r in roots}


def check(inv, kind, command, cwd, session):
    """Vet one guarded invocation; True when it was denied."""
    # Target working tree: cd/pushd prefix and/or `git -C` win, else hook cwd.
    # Unresolvable targets fail closed (a mutating command must be vettable).
    target, deny_reason = resolve_invocation(inv, cwd)
    if deny_reason:
        deny(deny_reason, session, {"command": command[:200], "reason": "unresolvable-target"})
        return True

    # Vaults are exempt entirely.
    for v in get_vaults():
        p = v.get("path")
        if p:
            p = os.path.realpath(p)
            if target == p or target.startswith(p + os.sep):
                return False

    repo_root = git(["rev-parse", "--show-toplevel"], cwd=target if os.path.isdir(target) else os.path.dirname(target))
    if not repo_root:
        return False  # not a repo; git will fail on its own
    repo_root = os.path.realpath(repo_root)

    # The session's own workspace root is exempt.
    project_dir = os.environ.get("CLAUDE_PROJECT_DIR")
    if project_dir:
        own_root = git(["rev-parse", "--show-toplevel"], cwd=project_dir)
        if own_root and os.path.realpath(own_root) == repo_root:
            return False

    # A repo resolving to no context is a routing gap — block loudly. The
    # exception is a scratch repo under a temp directory: nothing owns it,
    # so there is no mirror to protect and nothing to register. (An owned
    # clone there resolves through its remote and is vetted below — unless
    # eos-resolve itself fails, which reads as "no context" too.)
    resolved = get_context(repo_root)
    if not resolved:
        if any(repo_root == r or repo_root.startswith(r + os.sep)
               for r in scratch_roots()):
            return False
        deny(
            f"Git guardrail: {repo_root} resolves to no context — a routing "
            "gap, not a permission to proceed. Add an ownership pattern or "
            "machine root via the registry-maintenance skill, then retry.",
            session,
            {"target": repo_root, "reason": "unresolved"},
        )
        return True

    # Only default-branch checkouts are protected.
    branch = git(["rev-parse", "--abbrev-ref", "HEAD"], cwd=repo_root)
    default = None
    head_ref = git(["symbolic-ref", "refs/remotes/origin/HEAD"], cwd=repo_root)
    if head_ref:
        default = head_ref.rsplit("/", 1)[-1]
    if default is None and branch in ("main", "master"):
        default = branch
    if branch and default and branch == default:
        # A fast-forward-only sync from origin lands no local work.
        if kind == "ff-sync" and ff_sync_allowed(inv, default):
            return False
        deny(
            f"Git guardrail (ADR-0004): {repo_root} is a default-branch "
            f"checkout ({branch}) outside this session's workspace — local "
            "main is a read-only mirror. Only a fast-forward-only sync "
            "(`git pull --ff-only`) may update it. Provision a worktree "
            "for anything else: use the worktree-provisioning skill (cut "
            f"from origin/{default} after a fetch).",
            session,
            {"target": repo_root, "branch": branch},
        )
        return True
    return False


def main(data):
    if data.get("tool_name") != "Bash":
        return
    command = (data.get("tool_input") or {}).get("command", "")
    session = data.get("session_id", "unknown")
    if "git" not in command:
        return
    cwd = data.get("cwd") or os.getcwd()
    for inv in find_git_invocations(command):
        kind = classify(inv)
        if kind and check(inv, kind, command, cwd, session):
            return


if __name__ == "__main__":
    session = "unknown"
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        session = payload.get("session_id", "unknown")
        main(payload)
    except Exception as e:  # fail open
        print(f"eos-git-guardrail: {e}", file=sys.stderr)
        issue_breadcrumb("eos-git-guardrail", session, str(e), severity="blocking")
        sys.exit(0)
