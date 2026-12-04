#!/usr/bin/env python3
"""PATH-front command shim for the Codex runtime.

Claude's PreToolUse hooks do not run under Codex, so the Bash deny-list and the
credential-file read rule are applied here, at the process boundary, from the
same baseline the hooks read (`guardrails-runtime.json`, then
`guardrails-baseline.json`). The agent server writes one tiny stub per command
name into a directory it puts first on the Codex child's PATH; each stub runs
this script with the command name and its arguments.

    codex-shim.py [--runtime-config P] [--baseline P] [--log P] [--marker P]
                  [--real-path PATH] -- NAME [ARGS...]

* A shell (bash, sh, dash) invoked with `-c`/`-lc`: the command string is
  checked against `bash_deny` (and `gated_bash_deny` while the skill-gates
  marker exists, and the per-agent `extra_bash_deny` literals), the way
  `bash-guardrail.py` checks a Bash tool call.
* Any other denied command (git, rm, chmod, dd, kill, sudo, su, ...): the name
  and its arguments joined by spaces are checked against the same rows.
* A reader (cat, head, sed, grep, cp, ...): each file argument is checked
  against `path_deny` / `path_allow`.

A match prints the reason to stderr, writes a `deny` event to the guardrails
log and exits 126 without running anything. No match runs the real command
(found on PATH with the shim directory removed) in place of this process.
Fail-closed on a config that cannot be read at all: a denied-by-default shim
that lets every command through would be a silent off switch, so it exits 126.

This is the Codex half of a cooperative guardrail. It covers commands resolved
through PATH and nothing else. Known gaps, by design: a command called by
absolute path (`/usr/bin/cat`), a reader with no shim (`python3 -c
"open(...)"`, `dd if=` aside, any interpreter or binary not listed below), and a
shell that rebuilds PATH. The agent user can also write the shim stubs and the
guardrails log, so neither is tamper-proof. The container is the boundary.
"""
import fnmatch
import json
import os
import re
import shutil
import sys
import time

DEFAULT_RUNTIME_CONFIG = "/opt/trinity/guardrails-runtime.json"
DEFAULT_BASELINE = "/opt/trinity/guardrails-baseline.json"
DEFAULT_LOG = "/logs/guardrails.jsonl"
DEFAULT_MARKER = "/opt/trinity/skill-gates-active"
HOME = "/home/developer"

SHELLS = frozenset({"bash", "sh", "dash"})
READERS = frozenset({
    "cat", "head", "tail", "less", "more", "tac", "nl", "od", "xxd", "strings",
    "base64", "cp", "mv", "grep", "rg", "sed", "awk",
})
DENY_BINARIES = frozenset({
    "git", "rm", "chmod", "dd", "kill", "sudo", "su", "visudo",
    "shutdown", "reboot", "poweroff",
})
SHIMMED_NAMES = tuple(sorted(SHELLS | READERS | DENY_BINARIES))


def _log(log_path, event, **fields):
    try:
        os.makedirs(os.path.dirname(log_path), exist_ok=True)
        with open(log_path, "a") as fh:
            fh.write(json.dumps({"ts": time.time(), "event": event, "runtime": "codex",
                                 **fields}) + "\n")
    except Exception:
        pass


def _load(paths):
    for path in paths:
        if os.path.exists(path):
            with open(path) as fh:
                data = json.load(fh)
            if isinstance(data, dict):
                return data
    raise OSError("no guardrails config readable")


def _rows(entries):
    out = []
    for entry in entries or []:
        if isinstance(entry, dict):
            pattern, reason = entry.get("pattern", ""), entry.get("reason", "denied")
        else:
            pattern, reason = entry, "denied"
        try:
            out.append((re.compile(pattern), reason))
        except re.error:
            continue
    return out


def _shell_command(args):
    """The command string of `sh -c STRING` / `bash -o pipefail -c STRING`, or
    None. Like bash, options are read first (each `o`/`O` in an option
    cluster takes one word, so `-oo a b` takes two, and `--rcfile`/
    `--init-file` take the next word), a lone `-` or `--` ends them, and with
    `-c` the first word after them is the command string."""
    saw_c = False
    skip = 0
    for index, arg in enumerate(args):
        if skip:
            skip -= 1
            continue
        if arg in ("--", "-"):
            rest = args[index + 1:]
            return rest[0] if saw_c and rest else None
        if arg in ("--rcfile", "--init-file"):
            skip = 1
            continue
        if arg.startswith("--"):
            continue
        if arg[:1] in ("-", "+") and len(arg) > 1:
            flags = arg[1:]
            if arg[0] == "-" and "c" in flags:
                saw_c = True
            skip = flags.count("o") + flags.count("O")
            continue
        return arg if saw_c else None
    return None


def _normalise(path, cwd=None):
    """Absolute form of a file argument. A relative path is resolved against
    the directory the command runs in (`cd dir && cat file`), not HOME."""
    expanded = os.path.expanduser(path)
    if not os.path.isabs(expanded):
        if cwd is None:
            try:
                cwd = os.getcwd()
            except OSError:
                cwd = HOME
        expanded = os.path.join(cwd, expanded)
    return os.path.normpath("/" + expanded.lstrip("/"))


def _protected(path, deny, allow):
    """The matching `path_deny` pattern for a file argument, or ''."""
    full = _normalise(path)
    base = os.path.basename(full)
    allowed = base in allow and not os.path.islink(full)
    for pattern in deny:
        if allowed and "/" not in pattern:
            continue
        if fnmatch.fnmatch(full, pattern) or fnmatch.fnmatch(base, pattern):
            return pattern
    try:
        real = os.path.realpath(full)
    except OSError:
        return ""
    if real != full:
        for pattern in deny:
            if fnmatch.fnmatch(real, pattern) or fnmatch.fnmatch(os.path.basename(real), pattern):
                return pattern
    return ""


def _refuse(log, reason, **fields):
    _log(log, "deny", reason=reason, **fields)
    sys.stderr.write(f"Guardrail blocked: {reason}\n")
    sys.exit(126)


def main(argv):
    opts = {"--runtime-config": DEFAULT_RUNTIME_CONFIG, "--baseline": DEFAULT_BASELINE,
            "--log": DEFAULT_LOG, "--marker": DEFAULT_MARKER, "--real-path": None}
    i = 0
    while i < len(argv) and argv[i] != "--":
        if argv[i] in opts and i + 1 < len(argv):
            opts[argv[i]] = argv[i + 1]
            i += 2
        else:
            sys.stderr.write("Guardrail: bad shim invocation\n")
            return 126
    rest = argv[i + 1:]
    if not rest:
        sys.stderr.write("Guardrail: bad shim invocation\n")
        return 126
    name, args = rest[0], rest[1:]
    log = opts["--log"]

    try:
        config = _load([opts["--runtime-config"], opts["--baseline"]])
    except Exception:
        _log(log, "config_load_error", tool="Bash", command=name)
        sys.stderr.write("Guardrail: config unreadable (fail-closed)\n")
        return 126

    if name in SHELLS:
        command = _shell_command(args)
    elif name in DENY_BINARIES:
        command = " ".join([name] + args)
    else:
        command = None

    if command:
        rows = list(config.get("bash_deny", []))
        if os.path.lexists(opts["--marker"]):
            rows += config.get("gated_bash_deny", [])
        for pattern, reason in _rows(rows):
            if pattern.search(command):
                _refuse(log, reason, tool="Bash", pattern=pattern.pattern,
                        command_prefix=command[:120])
        for literal in config.get("extra_bash_deny", []) or []:
            if isinstance(literal, str) and literal and literal in command:
                _refuse(log, "matches per-agent deny rule", tool="Bash",
                        rule=literal[:80], command_prefix=command[:120])

    if name in READERS:
        deny = list(config.get("path_deny", [])) + list(config.get("extra_path_deny", []) or [])
        allow = config.get("path_allow", []) or []
        for arg in args:
            if arg.startswith("-") or not arg:
                continue
            hit = _protected(arg, deny, allow)
            if hit:
                _refuse(log, f"protected path ({hit})", tool="Read", command=name,
                        path=_normalise(arg)[:120])

    real_path = opts["--real-path"] or os.environ.get("PATH", "")
    real = shutil.which(name, path=real_path)
    if not real:
        sys.stderr.write(f"{name}: command not found\n")
        return 127
    os.execv(real, [real] + args)
    return 126  # unreachable


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
