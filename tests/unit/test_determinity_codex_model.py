"""Determinity runtime switch, agent side: the pinned model reaches `-m`.

A headless turn (task, pull, result callback) carries no model from the backend
for a non-Claude agent, and `_execute_codex` passed `model=None` straight to the
command builder, so `-m` was never emitted and Codex ran whatever its own
config named. The agent's pinned model (`AGENT_RUNTIME_MODEL`, set at create or
by `PUT /api/agents/{name}/runtime`) is held in `agent_state.current_model`; the
Claude headless path already falls back to it. Pinned here for Codex: the
fallback applies on every path, and an explicit per-turn model still wins.
"""
from __future__ import annotations

import pytest

# conftest wires the real docker/base-image/agent_server as `agent_server`.
from agent_server.services import codex_runtime  # noqa: E402
from agent_server.services.codex_runtime import CodexRuntime  # noqa: E402
from agent_server.state import agent_state  # noqa: E402

pytestmark = pytest.mark.unit


class _Stop(Exception):
    """Raised by the fake command builder: the test needs the argv, not a run."""


@pytest.fixture
def built(monkeypatch, tmp_path):
    """Drive the real `_execute_codex` up to the command builder; return the
    argv it would spawn."""
    seen = {}
    real_build = CodexRuntime._build_codex_command

    def fake_build(self, **kw):
        seen["cmd"] = real_build(self, **kw)
        raise _Stop()

    monkeypatch.setattr(CodexRuntime, "_build_codex_command", fake_build)
    monkeypatch.setattr(codex_runtime, "_load_openai_api_key", lambda: None)
    monkeypatch.setattr(codex_runtime, "_ensure_codex_home", lambda: str(tmp_path))
    monkeypatch.setattr(codex_runtime, "_has_subscription_auth", lambda _home: True)
    monkeypatch.setattr(codex_runtime, "_resolve_sandbox_mode", lambda: "danger-full-access")
    monkeypatch.setattr(codex_runtime, "_surface_unmapped_guardrails", lambda _t: None)

    def run(model, pinned):
        monkeypatch.setattr(agent_state, "current_model", pinned)
        seen.clear()
        import asyncio
        with pytest.raises(_Stop):
            asyncio.run(CodexRuntime()._execute_codex(
                prompt="hi", model=model, system_prompt=None, resume_thread_id=None,
                timeout_seconds=60, allowed_tools=None, execution_id="e-1",
            ))
        return seen["cmd"]
    return run


def _model_flag(cmd):
    return cmd[cmd.index("-m") + 1] if "-m" in cmd else None


def test_headless_turn_without_a_model_uses_the_pinned_model(built):
    assert _model_flag(built(None, "gpt-5.6-sol")) == "gpt-5.6-sol"


def test_an_explicit_turn_model_wins_over_the_pinned_one(built):
    assert _model_flag(built("gpt-5.5", "gpt-5.6-sol")) == "gpt-5.5"


def test_no_model_anywhere_emits_no_flag(built):
    assert _model_flag(built(None, None)) is None


def test_the_flag_sits_before_the_end_of_options_separator(built):
    cmd = built(None, "gpt-5.6-sol")
    assert cmd.index("-m") < cmd.index("--")


# ---------------------------------------------------------------------------
# Shared auth: the platform never writes an API-key login into the shared file
# ---------------------------------------------------------------------------

def _shared_home(monkeypatch, tmp_path, content):
    """CODEX_HOME whose auth.json links into a stand-in shared directory, as
    startup.sh lays it out. ``content`` None leaves the shared file missing."""
    import json
    import os
    shared = tmp_path / "shared"
    shared.mkdir()
    if content is not None:
        (shared / "auth.json").write_text(json.dumps(content))
    home = tmp_path / "codex-home"
    home.mkdir()
    os.symlink(shared / "auth.json", home / "auth.json")
    monkeypatch.setattr(codex_runtime, "_SHARED_CODEX_AUTH_DIR", str(shared))
    return str(home), shared


@pytest.mark.parametrize("content", [
    {"auth_mode": "chatgpt", "tokens": {"refresh_token": "r"}},   # the normal case
    {"auth_mode": "apikey", "OPENAI_API_KEY": "test-key-old"},         # a stale key login
    None,                                                          # file briefly missing
])
def test_no_api_key_login_ever_targets_the_shared_file(monkeypatch, tmp_path, content):
    import asyncio
    home, shared = _shared_home(monkeypatch, tmp_path, content)
    calls = []
    monkeypatch.setattr(codex_runtime, "_login_with_api_key",
                        lambda h, k: calls.append(h) or (True, ""))
    assert codex_runtime._needs_api_key_login(home, "test-key-new") is False
    asyncio.run(codex_runtime._materialize_api_key_auth(home, "test-key-new"))
    assert calls == []
    after = (shared / "auth.json")
    assert after.exists() == (content is not None)


def test_a_private_auth_json_still_gets_the_api_key_login(monkeypatch, tmp_path):
    """The guard is about the shared file only: an agent's own CODEX_HOME keeps
    the #2208 behaviour (missing -> log in)."""
    monkeypatch.setattr(codex_runtime, "_SHARED_CODEX_AUTH_DIR", str(tmp_path / "shared"))
    home = tmp_path / "own-home"
    home.mkdir()
    assert codex_runtime._needs_api_key_login(str(home), "test-key-new") is True
