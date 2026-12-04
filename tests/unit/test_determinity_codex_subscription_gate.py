"""Determinity: a Claude subscription token never reaches a Codex container.

A runtime switch keeps the agent's subscription row (no DB write, by design),
so every path that pushes that row's token into a running container must ask
the container's runtime first. Each path below has a codex case, which fails
without the gate, and a claude-code control, which proves the fake wiring
reaches the push when the gate is open.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

pytestmark = pytest.mark.unit

AGENT = "rt-agent"


def _container(runtime):
    return SimpleNamespace(
        status="running",
        labels={"trinity.agent-runtime": runtime} if runtime else {},
    )


@pytest.fixture
def world(monkeypatch):
    import services.docker_service as docker_service
    import services.subscription_auto_switch as sas

    state = {"runtime": "codex", "posts": [], "assigned": [], "selected": 0}

    monkeypatch.setattr(docker_service, "get_agent_container",
                        lambda name: _container(state["runtime"]))
    monkeypatch.setattr(docker_service, "get_agent_status_from_container",
                        lambda c: SimpleNamespace(status="running"))

    fake_db = SimpleNamespace(
        get_setting_value=lambda key, default=None: "true",
        get_agent_subscription_id=lambda name: "sub-1",
        get_subscription_token=lambda sid: f"token-of-{sid}",
        get_agents_by_subscription=lambda sid: [AGENT],
        record_rate_limit_event=lambda **kw: 1,
        get_subscription=lambda sid: SimpleNamespace(id=sid, name=sid),
        assign_subscription_to_agent=lambda a, s: state["assigned"].append((a, s)),
    )
    monkeypatch.setattr(sas, "db", fake_db)

    class Client:
        async def post(self, path, json=None, timeout=None):
            state["posts"].append((path, json))
            return SimpleNamespace(status_code=200, json=lambda: {})

    import services.agent_client as agent_client
    monkeypatch.setattr(agent_client, "get_agent_client", lambda name: Client())

    monkeypatch.setattr(sas, "_assigned_subscription_is_refused",
                        lambda sid: "refused")

    def select(sid):
        state["selected"] += 1
        return None

    monkeypatch.setattr(sas, "select_best_alternative_subscription", select)
    return SimpleNamespace(state=state, sas=sas)


def _run(coro):
    return asyncio.run(coro)


def test_hot_reload_pushes_no_token_into_a_codex_container(world):
    world.state["runtime"] = "codex"
    assert _run(world.sas._hot_reload_subscription_token(AGENT)) == "skipped_codex_runtime"
    assert world.state["posts"] == []


def test_hot_reload_still_pushes_to_a_claude_container(world):
    world.state["runtime"] = "claude-code"
    _run(world.sas._hot_reload_subscription_token(AGENT))
    assert [p for p, _ in world.state["posts"]] == ["/api/credentials/reload-token"]


def test_pre_dispatch_check_leaves_a_codex_agent_alone(world):
    world.state["runtime"] = "codex"
    assert _run(world.sas.ensure_serviceable_subscription(AGENT)) is None
    assert world.state["selected"] == 0
    assert world.state["assigned"] == [] and world.state["posts"] == []


def test_pre_dispatch_check_still_runs_for_a_claude_agent(world):
    world.state["runtime"] = "claude-code"
    _run(world.sas.ensure_serviceable_subscription(AGENT))
    assert world.state["selected"] == 1


def test_reactive_switch_leaves_a_codex_agent_alone(world, monkeypatch):
    world.state["runtime"] = "codex"
    events = []
    monkeypatch.setattr(world.sas.db, "record_rate_limit_event",
                        lambda **kw: events.append(kw) or 1, raising=False)
    assert _run(world.sas.handle_subscription_failure(AGENT, "429")) is None
    assert events, "the failure event is still recorded"
    assert world.state["selected"] == 0, "no alternative is even considered"
    assert world.state["assigned"] == [] and world.state["posts"] == []


def test_reactive_switch_still_runs_for_a_claude_agent(world, monkeypatch):
    world.state["runtime"] = "claude-code"
    calls = []

    def fake_select(sid):
        calls.append(sid)
        return None

    monkeypatch.setattr(world.sas, "select_best_alternative_subscription", fake_select)
    _run(world.sas.handle_subscription_failure(AGENT, "429"))
    assert calls == ["sub-1"], "the gate must be open for claude-code"


def test_key_rollover_pushes_no_token_into_a_codex_container(world):
    world.state["runtime"] = "codex"
    assert _run(world.sas.reload_subscription_for_all_agents("sub-1")) == {
        AGENT: "skipped_codex_runtime"}
    assert world.state["posts"] == []


def test_manual_reassignment_pushes_no_token_into_a_codex_container(world):
    """routers/subscriptions.py calls the same helper after the assign."""
    import inspect
    import routers.subscriptions as subs
    assert "_hot_reload_subscription_token" in inspect.getsource(subs)
    world.state["runtime"] = "codex"
    assert _run(world.sas._hot_reload_subscription_token(AGENT)) == "skipped_codex_runtime"
    assert world.state["posts"] == []


def test_a_gemini_container_keeps_the_legacy_push(world):
    """The gate is codex only: a legacy subscription row on another runtime is
    pushed as before (pinned in test_subscription_auto_switch_pingpong.py)."""
    world.state["runtime"] = "gemini-cli"
    _run(world.sas._hot_reload_subscription_token(AGENT))
    assert [p for p, _ in world.state["posts"]] == ["/api/credentials/reload-token"]


def test_the_failure_walk_records_nothing_and_moves_nothing_on_a_codex_agent(world, monkeypatch):
    """The push, chat and pull dispatchers drive the walk directly, not
    handle_subscription_failure, so it is gated on its own."""
    events = []
    monkeypatch.setattr(world.sas.db, "record_rate_limit_event",
                        lambda **kw: events.append(kw) or 1, raising=False)
    world.state["runtime"] = "codex"
    walk = world.sas.start_subscription_walk(AGENT, "schedule")
    assert _run(world.sas.advance_subscription_walk(walk, failure_kind="rate_limit")) is None
    assert walk.stop_reason == "no_subscription"
    assert events == [], "a codex refusal is not charged to the Claude subscription"
    assert world.state["assigned"] == [] and world.state["posts"] == []


def test_the_failure_walk_still_records_on_a_claude_agent(world, monkeypatch):
    events = []
    monkeypatch.setattr(world.sas.db, "record_rate_limit_event",
                        lambda **kw: events.append(kw) or 1, raising=False)
    world.state["runtime"] = "claude-code"
    walk = world.sas.start_subscription_walk(AGENT, "schedule")
    try:
        _run(world.sas.advance_subscription_walk(walk, failure_kind="rate_limit"))
    except Exception:  # noqa: BLE001 - the rest of the walk is not faked here
        pass
    assert [e["subscription_id"] for e in events] == ["sub-1"]
