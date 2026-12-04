"""Guardrails for the Codex runtime, where Trinity's Claude hooks do not run.

* Bash deny-list and credential-file reads: a PATH-front shim directory
  (`write_shims`), generated from the same baseline the hooks use. Whether
  `codex exec` 0.147.0 honours exec-policy `forbidden` rules could not be
  verified offline, so the shim is the mechanism, not a stopgap beside it.
* Leak scan (`leak_scan`): `credential_sanitizer` plus the baseline's
  `credential_patterns`, applied to every output path.
* Tool-call cap (`tool_call_cap`): the limit the stream counter enforces.
* `disallowed_tools` (`unenforceable_disallowed_tools`): what Codex cannot
  enforce, so the runtime switch can refuse an agent that needs it.

Network egress is the host's nft fence; nothing here tries to fence it.
"""
from __future__ import annotations

import json
import os
import re
import stat
import tempfile
from typing import Dict, Iterable, List, Optional

from ..utils.credential_sanitizer import REDACTION_PLACEHOLDER, sanitize_text
from ._runtime_config import _load_guardrails

HOOKS_DIR = "/opt/trinity/hooks"
SHIM_SCRIPT = os.path.join(HOOKS_DIR, "codex-shim.py")

# Claude tool names Codex can honour. Web search is off in `codex exec` unless
# `--search` is passed, which this runtime never does (pinned by a test).
CODEX_ENFORCED_DISALLOWED = frozenset({"WebSearch"})


def unenforceable_disallowed_tools(disallowed: Optional[Iterable[str]]) -> List[str]:
    """The names in `disallowed` Codex has no toggle for, in order."""
    return [t for t in (disallowed or []) if t not in CODEX_ENFORCED_DISALLOWED]


def tool_call_cap(chat: bool, max_turns: Optional[int] = None) -> Optional[int]:
    """Tool calls allowed in one Codex turn: the guardrails `max_turns_chat` /
    `max_turns_task`, tightened by the caller's `max_turns` when that is a
    smaller positive int (GUARD-003: a per-task value never raises the cap).
    None means no cap."""
    key = "max_turns_chat" if chat else "max_turns_task"
    value = _load_guardrails().get(key)
    try:
        cap = int(value) if value and int(value) > 0 else None
    except (TypeError, ValueError):
        cap = None
    if isinstance(max_turns, int) and not isinstance(max_turns, bool) and max_turns >= 1:
        if cap is None or max_turns < cap:
            return max_turns
    return cap


def _credential_regexes(guardrails: Optional[dict] = None) -> List["re.Pattern"]:
    rows = (guardrails if guardrails is not None else _load_guardrails()).get(
        "credential_patterns") or []
    out = []
    for row in rows:
        try:
            out.append(re.compile(row["pattern"]))
        except (KeyError, TypeError, re.error):
            continue
    return out


# A JSON Web Token (header.payload.signature, base64url). The Codex
# subscription auth.json holds two (id_token, access_token); the platform
# sanitizer has no JWT row, so this one is scanned on every Codex output path.
_JWT_RE = re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}")
# Shortest auth.json value redacted by exact match. Shorter strings (mode
# names, timestamps, ids) would erase ordinary text.
_MIN_SECRET_LEN = 16


def auth_secrets(codex_home: Optional[str]) -> List[str]:
    """Every secret string in `$CODEX_HOME/auth.json` (the shared subscription
    file on a shared-auth agent): the `tokens` values, including the refresh
    token, and the API key. Longest first, so a value that contains another is
    redacted whole. Empty when the file is missing or unreadable."""
    if not codex_home:
        return []
    try:
        with open(os.path.join(codex_home, "auth.json")) as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return []
    if not isinstance(data, dict):
        return []
    found = set()

    def walk(value):
        if isinstance(value, str):
            if len(value) >= _MIN_SECRET_LEN:
                found.add(value)
        elif isinstance(value, dict):
            for item in value.values():
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    walk(data.get("tokens"))
    walk(data.get("OPENAI_API_KEY"))
    return sorted(found, key=len, reverse=True)


def leak_scan(text: str, guardrails: Optional[dict] = None,
              secrets: Iterable[str] = ()) -> str:
    """Redact credentials from `text`: the exact `secrets` values (see
    `auth_secrets`), the platform sanitizer, every `credential_patterns` row of
    the guardrails baseline, then any JWT."""
    if not text:
        return text
    result = text
    for secret in secrets:
        if secret and secret in result:
            result = result.replace(secret, REDACTION_PLACEHOLDER)
    result = sanitize_text(result)
    for pattern in _credential_regexes(guardrails):
        result = pattern.sub(REDACTION_PLACEHOLDER, result)
    return _JWT_RE.sub(REDACTION_PLACEHOLDER, result)


def leak_scan_obj(value, guardrails: Optional[dict] = None,
                  secrets: Iterable[str] = (), _depth: int = 0):
    """`leak_scan` on every string inside a parsed JSONL event, keys included.
    Scanning the parsed value, not the raw line, keeps the JSON intact: a
    pattern that ran past a closing quote used to drop the whole line. A key
    that redacts to one already present gets a `#n` suffix so no value is lost."""
    if _depth > 20:
        return REDACTION_PLACEHOLDER
    if isinstance(value, str):
        return leak_scan(value, guardrails, secrets)
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            key = leak_scan(k, guardrails, secrets) if isinstance(k, str) else k
            if key in out:
                n = 2
                while f"{key}#{n}" in out:
                    n += 1
                key = f"{key}#{n}"
            out[key] = leak_scan_obj(v, guardrails, secrets, _depth + 1)
        return out
    if isinstance(value, list):
        return [leak_scan_obj(v, guardrails, secrets, _depth + 1) for v in value]
    return value


def write_shims(
    directory: str,
    *,
    python: str,
    shim_script: str = SHIM_SCRIPT,
    runtime_config: Optional[str] = None,
    baseline: Optional[str] = None,
    log: Optional[str] = None,
    marker: Optional[str] = None,
    names: Optional[Iterable[str]] = None,
) -> str:
    """Write one stub per guarded command into `directory` and return it.

    The stub is `exec PYTHON -I SHIM_SCRIPT [opts] --real-path PATH -- NAME "$@"`,
    where PATH is the caller's PATH without `directory`. The logic stays in the
    root-owned `codex-shim.py`; a stub only names it. Rewritten every turn.
    """
    os.makedirs(directory, mode=0o700, exist_ok=True)
    clean_path = os.pathsep.join(
        p for p in os.environ.get("PATH", "").split(os.pathsep)
        if p and os.path.abspath(p) != os.path.abspath(directory)
    )
    opts: Dict[str, Optional[str]] = {
        "--runtime-config": runtime_config, "--baseline": baseline,
        "--log": log, "--marker": marker, "--real-path": clean_path,
    }
    optstr = " ".join(f"{k} {_q(v)}" for k, v in opts.items() if v)
    if names is None:
        names = GUARDED_NAMES
    for name in names:
        path = os.path.join(directory, name)
        body = f'#!/bin/sh\nexec {_q(python)} -I {_q(shim_script)} {optstr} -- {name} "$@"\n'
        # A unique temp name per call: two turns starting together each write
        # their own file, and the last os.replace wins with identical content.
        fd, tmp = tempfile.mkstemp(prefix=f".{name}.", dir=directory)
        with os.fdopen(fd, "w") as fh:
            fh.write(body)
        os.chmod(tmp, stat.S_IRWXU)
        os.replace(tmp, path)
    return directory


def _q(value: str) -> str:
    return "'" + str(value).replace("'", "'\"'\"'") + "'"


# Must equal codex-shim.py SHIMMED_NAMES (pinned by a test).
GUARDED_NAMES = (
    "bash", "sh", "dash", "git", "rm", "chmod", "dd", "kill", "sudo", "su",
    "visudo", "shutdown", "reboot", "poweroff", "cat", "head", "tail", "less",
    "more", "tac", "nl", "od", "xxd", "strings", "base64", "cp", "mv", "grep",
    "rg", "sed", "awk",
)


def shim_env(env: Dict[str, str], directory: str) -> Dict[str, str]:
    """`env` with `directory` first on PATH and the shell pointed at its shim."""
    env = dict(env)
    env["PATH"] = directory + os.pathsep + env.get("PATH", "")
    env["SHELL"] = os.path.join(directory, "bash")
    return env
