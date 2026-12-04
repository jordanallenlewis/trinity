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
    """Tool calls allowed in one Codex turn: the caller's `max_turns`, else the
    guardrails `max_turns_chat` / `max_turns_task`. None means no cap."""
    if max_turns is not None:
        return int(max_turns) if int(max_turns) > 0 else None
    key = "max_turns_chat" if chat else "max_turns_task"
    value = _load_guardrails().get(key)
    try:
        return int(value) if value and int(value) > 0 else None
    except (TypeError, ValueError):
        return None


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


def leak_scan(text: str, guardrails: Optional[dict] = None) -> str:
    """Redact credentials from `text`: the platform sanitizer, then every
    `credential_patterns` row of the guardrails baseline."""
    if not text:
        return text
    result = sanitize_text(text)
    for pattern in _credential_regexes(guardrails):
        result = pattern.sub(REDACTION_PLACEHOLDER, result)
    return result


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
        tmp = path + ".new"
        with open(tmp, "w") as fh:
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
