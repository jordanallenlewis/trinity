"""Determinity: `PUT /api/agents/{name}/runtime`, the post-creation runtime switch.

Upstream fixes an agent's runtime at creation (`trinity.agent-runtime` label and
`AGENT_RUNTIME` env, both read back from Docker), so a switch is a recreate.
Pinned here:

  * the route: interactive admin only (a non-admin, an agent key, an admin MCP
    key and the system key get 403), 409 while the
    agent has a running execution, unknown or unsupported runtimes refused, a
    model id that could read as a CLI flag refused, the shared Codex auth mount
    only with runtime codex and a configured host directory, and no DB write of
    any kind (schedules, permissions, tags and the MCP key live in DB rows the
    route never touches);
  * the recreate: the NEW runtime decides the credential rules (a Claude
    subscription token never reaches a Codex container, and comes back on the
    switch back), the workspace volume is carried through a full round trip
    claude-code -> codex -> claude-code, and the shared auth mount is added by
    the switch to codex and dropped by the switch back.

The agent-side half (`-m` reaching the Codex CLI on a headless turn) is in
`tests/unit/test_determinity_codex_model.py`.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

pytestmark = pytest.mark.unit

AGENT = "rt-agent"
AUTH_DIR = "/srv/example/codex-auth"
MOUNT = "/opt/trinity/codex-auth"
WORKSPACE = {"Type": "volume", "Name": f"agent-{AGENT}-workspace",
             "Destination": "/home/developer", "RW": True}


# ---------------------------------------------------------------------------
# The route
# ---------------------------------------------------------------------------

def _principal(who):
    from models import User
    base = dict(id=1, username="admin", email="admin@example.com", role="admin")
    return {
        "admin_jwt": User(**base),
        "non_admin_jwt": User(**{**base, "role": "user"}),
        "agent_key": User(**base, mcp_scope="agent", mcp_key_id="k-agent", agent_name="other"),
        "admin_user_key": User(**base, mcp_scope="user", mcp_key_id="k-user"),
        "system_key": User(**base, mcp_scope="system", mcp_key_id="k-sys"),
    }[who]


@pytest.fixture
def runtime_api(monkeypatch):
    """The real agent_config router; Docker, the DB, the recreate and the audit
    sink are faked. The fake DB has ONLY the two reads the route may make, so
    any write (schedules, permissions, tags, keys) raises AttributeError.
    (The third read is the agent's guardrails, for the disallowed_tools check.)"""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    import routers.agent_config as ac
    import services.agent_service as agent_service
    import services.docker_service as docker_service

    get_current_user = ac.require_admin.__globals__["get_current_user"]
    state = {"running": False, "runtime": "claude-code", "user": None}
    fake_db = SimpleNamespace(
        agent_has_running_execution=lambda name: state["running"],
        get_agent_owner=lambda name: {"owner_username": "alice"},
        get_guardrails_config=lambda name: state.get("guardrails", {}),
    )
    monkeypatch.setattr(ac, "db", fake_db)
    container = SimpleNamespace(status="running", name=f"agent-{AGENT}")
    monkeypatch.setattr(ac, "get_agent_container",
                        lambda name: container if name == AGENT else None)
    monkeypatch.setattr(docker_service, "get_agent_runtime", lambda name: state["runtime"])
    state["model"] = "claude-sonnet-4-6"
    monkeypatch.setattr(docker_service, "read_runtime_model", lambda name: state["model"])
    state["probe_exit"] = 0
    probe = AsyncMock(side_effect=lambda *a, **k: {"exit_code": state["probe_exit"], "output": ""})
    monkeypatch.setattr(docker_service, "execute_command_in_container", probe)
    recreate = AsyncMock()
    monkeypatch.setattr(agent_service, "recreate_container_with_updated_config", recreate)
    import services.agent_service.lifecycle as lifecycle
    persist = AsyncMock(return_value=True)
    monkeypatch.setattr(lifecycle, "persist_switched_runtime", persist)
    audit = AsyncMock()
    monkeypatch.setattr(ac.platform_audit_service, "log", audit)
    monkeypatch.delenv("CODEX_SHARED_AUTH_DIR", raising=False)

    app = FastAPI()
    app.include_router(ac.router)
    app.dependency_overrides[get_current_user] = lambda: state["user"]
    client = TestClient(app)

    def call(body, who="admin_jwt", agent=AGENT):
        state["user"] = _principal(who)
        return client.put(f"/api/agents/{agent}/runtime", json=body)

    return SimpleNamespace(call=call, state=state, recreate=recreate, audit=audit,
                           container=container, probe=probe, persist=persist)


@pytest.mark.parametrize("who", ["non_admin_jwt", "agent_key", "admin_user_key", "system_key"])
def test_only_an_interactive_admin_may_switch(runtime_api, who):
    """A switch to codex turns the Claude hooks off: a grant, so a person in a
    signed-in session only (ent#1030), never a machine key — not even the
    admin's own MCP key or the system agent's."""
    r = runtime_api.call({"type": "codex"}, who=who)
    assert r.status_code == 403
    runtime_api.recreate.assert_not_called()


def test_refused_with_409_during_a_run(runtime_api):
    runtime_api.state["running"] = True
    r = runtime_api.call({"type": "codex", "model": "gpt-5.6-sol"})
    assert r.status_code == 409
    runtime_api.recreate.assert_not_called()
    runtime_api.audit.assert_not_called()


@pytest.mark.parametrize("rt", ["gemini-cli", "gemini", "claude", "bogus", ""])
def test_unknown_or_unsupported_runtime_refused(runtime_api, rt):
    r = runtime_api.call({"type": rt})
    assert r.status_code == 422
    runtime_api.recreate.assert_not_called()


@pytest.mark.parametrize("model", ["-c", "--sandbox=danger-full-access", "gpt 5", "a;b", "x" * 200])
def test_model_that_is_not_a_plain_id_refused(runtime_api, model):
    r = runtime_api.call({"type": "codex", "model": model})
    assert r.status_code == 422
    runtime_api.recreate.assert_not_called()


def test_unknown_agent_is_404(runtime_api):
    r = runtime_api.call({"type": "codex"}, agent="nobody")
    assert r.status_code == 404


def test_switch_to_codex_recreates_with_runtime_and_model(runtime_api):
    r = runtime_api.call({"type": "Codex", "model": "gpt-5.6-sol"})
    assert r.status_code == 200, r.text
    assert r.json() == {"agent_name": AGENT, "previous_runtime": "claude-code",
                        "runtime": "codex", "model": "gpt-5.6-sol",
                        "shared_codex_auth": False}
    args, kw = runtime_api.recreate.call_args
    assert args == (AGENT, runtime_api.container, "alice")
    assert kw["runtime"] == "codex"
    assert kw["env_overrides"] == {"AGENT_RUNTIME_MODEL": "gpt-5.6-sol"}
    assert kw["extra_binds"] is None
    # No shared auth asked for: any carried-forward mount is dropped.
    assert kw["drop_bind_targets"] == {MOUNT}
    # A stopped agent stays stopped; a running one is recreated running.
    assert kw["require_running"] is False and kw["preserve_run_state"] is True
    details = runtime_api.audit.call_args.kwargs["details"]
    assert details == {"previous_runtime": "claude-code", "runtime": "codex",
                       "model": "gpt-5.6-sol", "shared_codex_auth": False,
                       "recorded_in_template": True}
    # The switch is written where a rebuild of a removed container reads it.
    runtime_api.persist.assert_awaited_once_with(AGENT, "codex", "gpt-5.6-sol")


def test_shared_auth_mounts_the_directory(runtime_api, monkeypatch):
    monkeypatch.setenv("CODEX_SHARED_AUTH_DIR", AUTH_DIR)
    r = runtime_api.call({"type": "codex", "model": "gpt-5.6-sol", "shared_codex_auth": True})
    assert r.status_code == 200, r.text
    kw = runtime_api.recreate.call_args.kwargs
    assert kw["extra_binds"] == {AUTH_DIR: {"bind": MOUNT, "mode": "rw"}}
    assert kw["drop_bind_targets"] is None
    assert r.json()["shared_codex_auth"] is True
    # The ACL check ran inside the switched container, as the agent user.
    args, pkw = runtime_api.probe.call_args
    assert args[0] == runtime_api.container.name
    assert args[1][-2:] == [f"{MOUNT}/auth.json", MOUNT]
    assert pkw["user"] == "developer"
    assert runtime_api.recreate.call_count == 1


def test_shared_auth_without_the_acl_is_undone_and_refused(runtime_api, monkeypatch):
    """uid 1000 cannot read/write the shared file: the switch is rolled back to
    the previous runtime and model, the mount dropped, and nothing audited."""
    monkeypatch.setenv("CODEX_SHARED_AUTH_DIR", AUTH_DIR)
    runtime_api.state["probe_exit"] = 1
    r = runtime_api.call({"type": "codex", "model": "gpt-5.6-sol", "shared_codex_auth": True})
    assert r.status_code == 409
    assert "setfacl" in r.json()["detail"] and "undone" in r.json()["detail"]
    assert runtime_api.recreate.call_count == 2
    undo = runtime_api.recreate.call_args_list[1].kwargs
    assert undo["runtime"] == "claude-code"
    assert undo["env_overrides"] == {"AGENT_RUNTIME_MODEL": "claude-sonnet-4-6"}
    assert undo["drop_bind_targets"] == {MOUNT}
    assert not undo.get("extra_binds")
    runtime_api.audit.assert_not_called()


def test_shared_auth_on_a_stopped_agent_is_refused(runtime_api, monkeypatch):
    monkeypatch.setenv("CODEX_SHARED_AUTH_DIR", AUTH_DIR)
    runtime_api.container.status = "exited"
    r = runtime_api.call({"type": "codex", "shared_codex_auth": True})
    assert r.status_code == 409
    runtime_api.recreate.assert_not_called()


def test_a_switch_without_shared_auth_runs_no_probe(runtime_api):
    r = runtime_api.call({"type": "codex"})
    assert r.status_code == 200, r.text
    runtime_api.probe.assert_not_called()


def test_shared_auth_needs_codex(runtime_api, monkeypatch):
    monkeypatch.setenv("CODEX_SHARED_AUTH_DIR", AUTH_DIR)
    r = runtime_api.call({"type": "claude-code", "shared_codex_auth": True})
    assert r.status_code == 422
    runtime_api.recreate.assert_not_called()


def test_shared_auth_needs_the_host_directory_configured(runtime_api):
    r = runtime_api.call({"type": "codex", "shared_codex_auth": True})
    assert r.status_code == 503
    runtime_api.recreate.assert_not_called()


def test_undo_is_the_same_call_with_claude_code(runtime_api):
    runtime_api.state["runtime"] = "codex"
    r = runtime_api.call({"type": "claude-code"})
    assert r.status_code == 200, r.text
    assert r.json()["previous_runtime"] == "codex"
    kw = runtime_api.recreate.call_args.kwargs
    assert kw["runtime"] == "claude-code"
    assert kw["env_overrides"] == {"AGENT_RUNTIME_MODEL": ""}
    assert kw["drop_bind_targets"] == {MOUNT}


# ---------------------------------------------------------------------------
# The recreate (real `recreate_container_with_updated_config`, #3813 harness)
# ---------------------------------------------------------------------------

def _old(env: dict, labels: dict, mounts: list):
    return SimpleNamespace(
        attrs={
            "Config": {"Env": [f"{k}={v}" for k, v in env.items()],
                       "Image": "trinity-agent-base:latest",
                       "Labels": {"trinity.ssh-port": "2222", **labels}},
            "HostConfig": {"RestartPolicy": {}},
            "Mounts": list(mounts),
        },
        status="running",
    )


def _recreate(monkeypatch, old, **kwargs):
    """Run the real recreate and return (env, labels, volumes) handed to the
    container-run tail. The agent has a Claude subscription assigned."""
    from services.agent_service import lifecycle

    captured: dict = {}

    async def _fake_provision(name, **kw):
        captured.update(kw)
        return SimpleNamespace(name=f"agent-{name}")

    monkeypatch.setattr(lifecycle, "_provision_folders_and_run_agent_container", _fake_provision)
    monkeypatch.setattr(lifecycle, "validate_base_image", lambda image: None)
    monkeypatch.setattr(lifecycle, "get_agent_full_capabilities", lambda: False)
    monkeypatch.setattr(lifecycle, "get_agent_default_resources", lambda: {"cpu": "2", "memory": "4g"})

    async def _noop(*a, **kw):
        return None
    monkeypatch.setattr(lifecycle, "container_stop", _noop)
    monkeypatch.setattr(lifecycle, "container_remove", _noop)

    async def _img(_i):
        return SimpleNamespace(labels={})
    monkeypatch.setattr(lifecycle, "image_get", _img)
    for name, val in (
        ("get_agent_subscription_id", "sub-1"), ("get_subscription_token", "sub-token"),
        ("get_use_platform_api_key", False),
        ("get_resource_limits", None), ("get_guardrails_config", None),
        ("get_agent_github_pat", None), ("get_git_config", None),
        ("get_public_mount_path", "/home/developer/public"),
    ):
        monkeypatch.setattr(lifecycle.db, name, (lambda v: (lambda *a, **k: v))(val))

    asyncio.run(lifecycle.recreate_container_with_updated_config(AGENT, old, "owner", **kwargs))
    return captured["env_vars"], captured["labels"], captured["base_volumes"]


def _as_mounts(volumes: dict) -> list:
    """What Docker would report as `Mounts` for a container run with `volumes`."""
    out = []
    for src, spec in volumes.items():
        if src.startswith("/"):
            out.append({"Type": "bind", "Source": src, "Destination": spec["bind"],
                        "RW": spec["mode"] == "rw"})
        else:
            out.append({"Type": "volume", "Name": src, "Destination": spec["bind"],
                        "RW": spec["mode"] == "rw"})
    return out


def test_round_trip_keeps_workspace_and_moves_the_credential_with_the_runtime(monkeypatch):
    claude_env = {"AGENT_NAME": AGENT, "AGENT_RUNTIME": "claude-code",
                  "CLAUDE_CODE_OAUTH_TOKEN": "sub-token", "KEEP": "me"}
    claude_labels = {"trinity.agent-name": AGENT, "trinity.agent-runtime": "claude-code",
                     "trinity.template": "t"}

    # claude-code -> codex, with the shared auth mount
    env, labels, vols = _recreate(
        monkeypatch, _old(claude_env, claude_labels, [WORKSPACE]),
        runtime="codex", env_overrides={"AGENT_RUNTIME_MODEL": "gpt-5.6-sol"},
        extra_binds={AUTH_DIR: {"bind": MOUNT, "mode": "rw"}},
        require_running=False, preserve_run_state=True,
    )
    assert env["AGENT_RUNTIME"] == "codex"
    assert labels["trinity.agent-runtime"] == "codex"
    # The host egress fence keys on `trinity.runtime`: same value, always.
    assert labels["trinity.runtime"] == "codex"
    assert env["AGENT_RUNTIME_MODEL"] == "gpt-5.6-sol"
    # The NEW runtime decides: a Claude subscription token never reaches Codex.
    assert "CLAUDE_CODE_OAUTH_TOKEN" not in env
    assert vols[WORKSPACE["Name"]] == {"bind": "/home/developer", "mode": "rw"}
    assert vols[AUTH_DIR] == {"bind": MOUNT, "mode": "rw"}
    assert env["KEEP"] == "me" and labels["trinity.template"] == "t"

    # An unrelated later recreate (e.g. MCP-key rotation) keeps the mount.
    codex_old = _old(env, labels, _as_mounts(vols))
    _, labels2, vols2 = _recreate(monkeypatch, codex_old)
    assert labels2["trinity.agent-runtime"] == labels2["trinity.runtime"] == "codex"
    assert vols2[AUTH_DIR] == {"bind": MOUNT, "mode": "rw"}

    # codex -> claude-code: the switch back drops the mount, restores the token.
    env3, labels3, vols3 = _recreate(
        monkeypatch, _old(env, labels, _as_mounts(vols)),
        runtime="claude-code", env_overrides={"AGENT_RUNTIME_MODEL": ""},
        drop_bind_targets={MOUNT}, require_running=False, preserve_run_state=True,
    )
    assert env3["AGENT_RUNTIME"] == "claude-code"
    assert labels3["trinity.agent-runtime"] == labels3["trinity.runtime"] == "claude-code"
    assert env3["CLAUDE_CODE_OAUTH_TOKEN"] == "sub-token"
    assert env3["AGENT_RUNTIME_MODEL"] == ""
    assert AUTH_DIR not in vols3
    assert all(spec["bind"] != MOUNT for spec in vols3.values())
    assert vols3[WORKSPACE["Name"]] == {"bind": "/home/developer", "mode": "rw"}
    assert env3["KEEP"] == "me" and labels3["trinity.template"] == "t"


def test_recreate_without_runtime_keeps_the_old_runtime(monkeypatch):
    env, labels, _ = _recreate(
        monkeypatch,
        _old({"AGENT_RUNTIME": "codex"}, {"trinity.agent-runtime": "codex"}, [WORKSPACE]),
    )
    assert env["AGENT_RUNTIME"] == "codex"
    assert labels["trinity.agent-runtime"] == "codex"
    # An agent created before the fence label existed gains it on any recreate.
    assert labels["trinity.runtime"] == "codex"
    assert "CLAUDE_CODE_OAUTH_TOKEN" not in env


def test_every_label_site_writes_both_runtime_labels_from_one_value():
    """Create, recreate and recreate-missing each write `trinity.runtime`
    beside `trinity.agent-runtime` from the same expression, so the fence
    label cannot drift from the runtime the platform reads (source check:
    the create and missing-container paths need Docker to drive)."""
    import inspect
    from services.agent_service import crud, lifecycle

    crud_src = inspect.getsource(crud)
    assert "'trinity.agent-runtime': config.runtime or 'claude-code'," in crud_src
    assert "'trinity.runtime': config.runtime or 'claude-code'," in crud_src
    missing_src = inspect.getsource(lifecycle.recreate_missing_container)
    assert '"trinity.agent-runtime": runtime,' in missing_src
    assert '"trinity.runtime": runtime,' in missing_src


def test_start_check_accepts_what_the_recreate_wrote_for_each_runtime(monkeypatch):
    """The start-time check (`check_api_key_env_matches`) must accept the env
    the recreate itself writes, or every start recreates again and kills a
    turn in flight. The subscription row stays after a switch to codex, so
    the check has to follow the container's runtime like the recreate does."""
    from services.agent_service import helpers

    claude_env = {"AGENT_NAME": AGENT, "AGENT_RUNTIME": "claude-code",
                  "CLAUDE_CODE_OAUTH_TOKEN": "sub-token"}
    claude_labels = {"trinity.agent-name": AGENT, "trinity.agent-runtime": "claude-code"}
    env, labels, vols = _recreate(
        monkeypatch, _old(claude_env, claude_labels, [WORKSPACE]),
        runtime="codex", require_running=False, preserve_run_state=True,
    )
    for name, val in (("get_agent_subscription_id", "sub-1"),
                      ("get_subscription_token", "sub-token"),
                      ("get_use_platform_api_key", False)):
        monkeypatch.setattr(helpers.db, name, (lambda v: (lambda *a, **k: v))(val))

    codex = _old(env, labels, _as_mounts(vols))
    assert helpers.check_api_key_env_matches(codex, AGENT) is True
    # ...and stays accepted after any further recreate.
    env2, labels2, vols2 = _recreate(monkeypatch, codex)
    assert helpers.check_api_key_env_matches(_old(env2, labels2, _as_mounts(vols2)), AGENT) is True
    # A Claude token on a codex container is still a mismatch.
    leaked = _old({**env, "CLAUDE_CODE_OAUTH_TOKEN": "sub-token"}, labels, [WORKSPACE])
    assert helpers.check_api_key_env_matches(leaked, AGENT) is False
    # Label only (no AGENT_RUNTIME env) resolves the same way as the recreate.
    label_only = _old({k: v for k, v in env.items() if k != "AGENT_RUNTIME"}, labels, [WORKSPACE])
    assert helpers.check_api_key_env_matches(label_only, AGENT) is True

    # Back on claude-code the subscription rule applies unchanged.
    env3, labels3, vols3 = _recreate(
        monkeypatch, codex, runtime="claude-code",
        require_running=False, preserve_run_state=True,
    )
    assert helpers.check_api_key_env_matches(_old(env3, labels3, _as_mounts(vols3)), AGENT) is True
    no_token = _old({k: v for k, v in env3.items() if k != "CLAUDE_CODE_OAUTH_TOKEN"},
                    labels3, [WORKSPACE])
    assert helpers.check_api_key_env_matches(no_token, AGENT) is False


def _tracking_lock(monkeypatch):
    """Replace the per-agent switch lock with one that records whether it is
    held, so a test can see what ran inside it."""
    import contextlib
    import services.subscription_auto_switch as sas

    held = {"now": False, "taken": 0}

    @contextlib.asynccontextmanager
    async def _cm():
        held["now"] = True
        held["taken"] += 1
        try:
            yield
        finally:
            held["now"] = False

    async def _lock(name):
        assert name == AGENT
        return _cm()

    monkeypatch.setattr(sas, "agent_switch_lock", _lock)
    return held


def test_run_check_and_recreate_happen_under_the_switch_lock(runtime_api, monkeypatch):
    held = _tracking_lock(monkeypatch)
    seen = []
    runtime_api.state["running"] = False
    import routers.agent_config as ac
    orig = ac.db.agent_has_running_execution
    monkeypatch.setattr(ac.db, "agent_has_running_execution",
                        lambda name: (seen.append(("run_check", held["now"])), orig(name))[1])
    runtime_api.recreate.side_effect = lambda *a, **k: seen.append(("recreate", held["now"]))

    r = runtime_api.call({"type": "codex"})
    assert r.status_code == 200, r.text
    assert held["taken"] == 1
    assert seen == [("run_check", True), ("recreate", True)]


def test_recreate_starts_from_the_container_read_under_the_lock(runtime_api, monkeypatch):
    """A credential restart that held the lock may have replaced the
    container; the switch must recreate the one that runs now."""
    _tracking_lock(monkeypatch)
    import routers.agent_config as ac
    old = runtime_api.container
    replacement = SimpleNamespace(status="running", name=f"agent-{AGENT}")
    calls = {"n": 0}

    def _get(name):
        if name != AGENT:
            return None
        calls["n"] += 1
        return old if calls["n"] == 1 else replacement

    monkeypatch.setattr(ac, "get_agent_container", _get)
    r = runtime_api.call({"type": "codex"})
    assert r.status_code == 200, r.text
    args, _ = runtime_api.recreate.call_args
    assert args[1] is replacement


def test_container_gone_under_the_lock_is_404_and_nothing_audited(runtime_api, monkeypatch):
    _tracking_lock(monkeypatch)
    import routers.agent_config as ac
    calls = {"n": 0}

    def _get(name):
        calls["n"] += 1
        return runtime_api.container if calls["n"] == 1 else None

    monkeypatch.setattr(ac, "get_agent_container", _get)
    r = runtime_api.call({"type": "codex"})
    assert r.status_code == 404
    runtime_api.recreate.assert_not_called()
    runtime_api.audit.assert_not_called()


# ---------------------------------------------------------------------------
# A removed container comes back on the runtime it was switched to
# ---------------------------------------------------------------------------

def _rebuild(monkeypatch, template, auth_dir=None):
    """Drive the real `recreate_missing_container`; return what it hands to the
    run tail."""
    from unittest.mock import MagicMock, Mock
    import services.agent_service.lifecycle as mod

    captured = {}

    async def provision(name, **kw):
        captured.update(kw)
        return SimpleNamespace(name=f"agent-{name}", status="created")

    monkeypatch.setattr(mod, "_provision_folders_and_run_agent_container", provision)
    monkeypatch.setattr(mod, "_read_template_yaml_from_volume", AsyncMock(return_value=template))
    monkeypatch.setattr(mod, "_apply_persisted_auth_env", Mock())
    monkeypatch.setattr(mod, "validate_base_image", Mock())
    monkeypatch.setattr(mod, "get_next_available_port", Mock(return_value=2245))
    monkeypatch.setattr(mod, "get_agent_full_capabilities", Mock(return_value=False))
    monkeypatch.setattr(mod, "get_agent_default_resources",
                        Mock(return_value={"cpu": "2", "memory": "4g"}))
    fake_db = MagicMock()
    fake_db.get_agent_owner.return_value = {"owner_username": "bob"}
    fake_db.get_resource_limits.return_value = {}
    fake_db.get_git_config.return_value = None
    fake_db.deactivate_agent_mcp_keys.return_value = 0
    fake_db.create_agent_mcp_api_key.return_value = Mock(api_key="k")
    fake_db.get_volume_base_name.side_effect = lambda n: n
    monkeypatch.setattr(mod, "db", fake_db)
    if auth_dir is None:
        monkeypatch.delenv("CODEX_SHARED_AUTH_DIR", raising=False)
    else:
        monkeypatch.setenv("CODEX_SHARED_AUTH_DIR", auth_dir)
    asyncio.run(mod.recreate_missing_container(AGENT))
    return captured


def test_rebuild_of_a_removed_container_uses_the_switched_runtime(monkeypatch):
    got = _rebuild(monkeypatch, {"runtime": {"type": "codex", "model": "gpt-5.6-sol"}})
    assert got["env_vars"]["AGENT_RUNTIME"] == "codex"
    assert got["env_vars"]["AGENT_RUNTIME_MODEL"] == "gpt-5.6-sol"
    assert got["labels"]["trinity.agent-runtime"] == got["labels"]["trinity.runtime"] == "codex"


def test_rebuild_never_mounts_shared_auth_from_an_agent_writable_file(monkeypatch):
    """template.yaml is agent-writable: a `shared_codex_auth` flag in it must
    not mount the platform's Codex auth directory. Only the admin's switch
    does."""
    got = _rebuild(monkeypatch, {"runtime": {"type": "codex", "shared_codex_auth": True}},
                   AUTH_DIR)
    assert all(spec["bind"] != MOUNT for spec in got["base_volumes"].values())
    assert AUTH_DIR not in got["base_volumes"]


def test_persist_switched_runtime_rewrites_only_the_runtime_block(tmp_path, monkeypatch):
    """Run the real script against a real file, through the throwaway container
    call: the other keys survive, the runtime block is the switch."""
    import subprocess
    import sys
    import services.agent_service.lifecycle as mod

    seen = {}

    async def fake_run(image, command=None, **kw):
        seen["volumes"] = kw["volumes"]
        seen["net"] = kw["network_disabled"]
        script = command[2].replace("/home/developer/template.yaml", str(tmp_path / "template.yaml"))
        subprocess.run([sys.executable, "-c", script, *command[3:]], check=True)
        return b""

    monkeypatch.setattr(mod, "containers_run", fake_run)
    monkeypatch.setattr(mod, "_workspace_volume_name", lambda n: f"vol-{n}")
    (tmp_path / "template.yaml").write_text("name: demo\nruntime:\n  type: claude-code\n")
    assert asyncio.run(mod.persist_switched_runtime(AGENT, "codex", "gpt-5.6-sol")) is True
    import yaml
    data = yaml.safe_load((tmp_path / "template.yaml").read_text())
    assert data == {"name": "demo", "runtime": {"type": "codex", "model": "gpt-5.6-sol"}}
    assert seen["volumes"] == {f"vol-{AGENT}": {"bind": "/home/developer", "mode": "rw"}}
    assert seen["net"] is True
    # The switch back leaves no model behind.
    assert asyncio.run(mod.persist_switched_runtime(AGENT, "claude-code", None)) is True
    assert yaml.safe_load((tmp_path / "template.yaml").read_text())["runtime"] == {"type": "claude-code"}


def test_persist_failure_is_logged_not_raised(monkeypatch):
    import services.agent_service.lifecycle as mod

    async def boom(*a, **k):
        raise RuntimeError("docker down")

    monkeypatch.setattr(mod, "containers_run", boom)
    monkeypatch.setattr(mod, "_workspace_volume_name", lambda n: n)
    assert asyncio.run(mod.persist_switched_runtime(AGENT, "codex", None)) is False


# ---------------------------------------------------------------------------
# startup.sh: the shared Codex auth link follows the runtime
# ---------------------------------------------------------------------------

def _run_codex_block(tmp_path, runtime, link_target=None, plain_file=False, shared_present=True):
    """Run the real Codex block of startup.sh with its two fixed paths pointed
    into tmp_path. Returns the CODEX_HOME directory."""
    import os
    import subprocess
    from pathlib import Path

    src = (Path(__file__).resolve().parents[2] / "docker/base-image/startup.sh").read_text()
    start = src.index("# === Codex runtime setup (#1187) ===")
    end = src.index("# Ensure core agent-server dependencies")
    shared = tmp_path / "shared"
    shared.mkdir(exist_ok=True)
    if shared_present:
        (shared / "auth.json").write_text("{}")
    home = tmp_path / "home"
    (home / ".tmp" / "codex").mkdir(parents=True, exist_ok=True)
    codex_home = home / ".tmp" / "codex"
    block = (src[start:end]
             .replace("/home/developer", str(home))
             .replace("/opt/trinity/codex-auth", str(shared)))
    link = codex_home / "auth.json"
    if plain_file:
        link.write_text("{}")
    elif link_target:
        os.symlink(link_target.replace("/opt/trinity/codex-auth", str(shared)), link)
    script = tmp_path / "block.sh"
    script.write_text(block)
    env = {"PATH": os.environ["PATH"], "AGENT_TMPDIR": str(home / ".tmp")}
    if runtime:
        env["AGENT_RUNTIME"] = runtime
    subprocess.run(["bash", str(script)], check=True, env=env, capture_output=True)
    return codex_home


def test_switch_back_to_claude_removes_the_shared_auth_link(tmp_path):
    home = _run_codex_block(tmp_path, "claude-code",
                            link_target="/opt/trinity/codex-auth/auth.json",
                            shared_present=False)
    assert not (home / "auth.json").is_symlink() and not (home / "auth.json").exists()


def test_no_runtime_set_is_claude_and_also_drops_the_link(tmp_path):
    home = _run_codex_block(tmp_path, None,
                            link_target="/opt/trinity/codex-auth/auth.json")
    assert not (home / "auth.json").is_symlink()


def test_a_link_elsewhere_or_a_plain_file_is_left_alone(tmp_path):
    home = _run_codex_block(tmp_path, "claude-code", link_target="/somewhere/else.json")
    assert (home / "auth.json").is_symlink()
    other = tmp_path / "second"
    other.mkdir()
    home2 = _run_codex_block(other, "claude-code", plain_file=True)
    assert (home2 / "auth.json").is_file() and not (home2 / "auth.json").is_symlink()


def test_codex_with_the_mount_links_and_without_it_drops_the_stale_link(tmp_path):
    home = _run_codex_block(tmp_path, "codex")
    assert (home / "auth.json").is_symlink()
    assert (home / "auth.json").resolve() == (tmp_path / "shared" / "auth.json").resolve()
    other = tmp_path / "second"
    other.mkdir()
    home2 = _run_codex_block(other, "codex",
                             link_target="/opt/trinity/codex-auth/auth.json",
                             shared_present=False)
    assert not (home2 / "auth.json").is_symlink()


# ---------------------------------------------------------------------------
# Test gaps from the review: create labels, env vs label, the probe, the lock
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("runtime", ["claude-code", "codex"])
def test_create_writes_the_runtime_to_env_and_both_labels(monkeypatch, runtime):
    """Behavioural: the labels and env the create hands to Docker, so a create
    that hard-codes one of them (with the old line left in a comment) fails."""
    from models import AgentConfig
    from services.agent_service import crud

    captured = {}

    async def fake_run(image, **kw):
        captured.update(kw)
        return SimpleNamespace(labels=kw["labels"])

    monkeypatch.setattr(crud, "containers_run", fake_run)
    monkeypatch.setattr(crud, "get_agent_full_capabilities", lambda: False)
    config = AgentConfig(name="a1", template="github:org/repo", port=2230, runtime=runtime,
                         resources={"cpu": "2", "memory": "4g"})
    user = SimpleNamespace(agent_name=None, username="owner")
    asyncio.run(crud._create_agent_container(config, {}, {}, user, None))
    assert captured["labels"]["trinity.agent-runtime"] == runtime
    assert captured["labels"]["trinity.runtime"] == runtime
    assert crud._build_base_env(config)["AGENT_RUNTIME"] == runtime


def test_recreate_follows_the_env_when_env_and_label_disagree(monkeypatch):
    """The agent server reads the env, so the env decides: credential rules
    and the fence label both follow it, and the label is corrected."""
    env, labels, _ = _recreate(
        monkeypatch,
        _old({"AGENT_RUNTIME": "codex", "CLAUDE_CODE_OAUTH_TOKEN": "sub-token"},
             {"trinity.agent-runtime": "claude-code"}, [WORKSPACE]),
    )
    assert "CLAUDE_CODE_OAUTH_TOKEN" not in env
    assert labels["trinity.runtime"] == "codex"
    env, labels, _ = _recreate(
        monkeypatch,
        _old({"AGENT_RUNTIME": "claude-code"}, {"trinity.agent-runtime": "codex"}, [WORKSPACE]),
    )
    assert env["CLAUDE_CODE_OAUTH_TOKEN"] == "sub-token"
    assert labels["trinity.runtime"] == "claude-code"


def test_start_check_follows_the_env_when_env_and_label_disagree(monkeypatch):
    from services.agent_service import helpers

    for name, val in (("get_agent_subscription_id", "sub-1"),
                      ("get_subscription_token", "sub-token"),
                      ("get_use_platform_api_key", False)):
        monkeypatch.setattr(helpers.db, name, (lambda v: (lambda *a, **k: v))(val))
    # env says codex, label says claude-code: a token is the mismatch
    with_token = _old({"AGENT_RUNTIME": "codex", "CLAUDE_CODE_OAUTH_TOKEN": "sub-token"},
                      {"trinity.agent-runtime": "claude-code"}, [WORKSPACE])
    without = _old({"AGENT_RUNTIME": "codex"}, {"trinity.agent-runtime": "claude-code"}, [WORKSPACE])
    assert helpers.check_api_key_env_matches(with_token, AGENT) is False
    assert helpers.check_api_key_env_matches(without, AGENT) is True
    # env says claude-code, label says codex: the subscription rule applies
    claude = _old({"AGENT_RUNTIME": "claude-code"}, {"trinity.agent-runtime": "codex"}, [WORKSPACE])
    assert helpers.check_api_key_env_matches(claude, AGENT) is False


def _probe(tmp_path, *, file_mode, dir_mode, present=True):
    """Run the real shared-auth probe against a real file and directory."""
    import subprocess
    import routers.agent_config as ac

    d = tmp_path / "auth"
    d.mkdir(exist_ok=True)
    f = d / "auth.json"
    if f.exists():
        f.unlink()
    if present:
        f.write_text("{}")
        f.chmod(file_mode)
    d.chmod(dir_mode)
    cmd = list(ac._SHARED_AUTH_PROBE[:-2]) + [str(f), str(d)]
    try:
        return subprocess.run(cmd, capture_output=True).returncode
    finally:
        d.chmod(0o700)
        if f.exists():
            f.chmod(0o600)


def test_probe_needs_read_write_on_the_file_and_write_on_its_directory(tmp_path):
    import os
    if os.geteuid() == 0:
        pytest.skip("root bypasses file modes")
    assert _probe(tmp_path, file_mode=0o600, dir_mode=0o700) == 0
    # file readable and writable, directory not writable: a rename-based
    # refresh would fail, so the probe fails
    assert _probe(tmp_path, file_mode=0o600, dir_mode=0o500) != 0
    assert _probe(tmp_path, file_mode=0o400, dir_mode=0o700) != 0   # not writable
    assert _probe(tmp_path, file_mode=0o200, dir_mode=0o700) != 0   # not readable
    assert _probe(tmp_path, file_mode=0o600, dir_mode=0o700, present=False) != 0


def test_agent_stopped_between_the_first_check_and_the_lock_is_refused_inside_it(
        runtime_api, monkeypatch):
    """The first status check passes; the container is stopped by the time the
    lock is held. The 409 must come from the re-check inside the lock (the
    check before it cannot catch this), with nothing recreated."""
    monkeypatch.setenv("CODEX_SHARED_AUTH_DIR", AUTH_DIR)
    held = _tracking_lock(monkeypatch)
    import routers.agent_config as ac
    running = SimpleNamespace(status="running", name=f"agent-{AGENT}")
    stopped = SimpleNamespace(status="exited", name=f"agent-{AGENT}")
    calls = {"n": 0}

    def _get(name):
        calls["n"] += 1
        # the pre-lock read sees it running; the read inside the lock does not
        return running if (calls["n"] == 1) else stopped

    monkeypatch.setattr(ac, "get_agent_container", _get)

    r = runtime_api.call({"type": "codex", "shared_codex_auth": True})
    assert r.status_code == 409
    assert "start the agent first" in r.json()["detail"]
    assert held["taken"] == 1 and calls["n"] == 2
    runtime_api.recreate.assert_not_called()
    runtime_api.audit.assert_not_called()


# ---------------------------------------------------------------------------
# disallowed_tools: refused at the switch when Codex cannot enforce them
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("tools", [["Bash"], ["WebSearch", "Write"], ["mcp__x__y"]])
def test_switch_to_codex_is_refused_for_a_tool_codex_cannot_enforce(runtime_api, tools):
    runtime_api.state["guardrails"] = {"disallowed_tools": tools}
    r = runtime_api.call({"type": "codex"})
    assert r.status_code == 409
    assert "disallowed_tools cannot be enforced" in r.json()["detail"]
    runtime_api.recreate.assert_not_called()
    runtime_api.audit.assert_not_called()


def test_web_search_alone_can_be_enforced_and_switches(runtime_api):
    runtime_api.state["guardrails"] = {"disallowed_tools": ["WebSearch"]}
    assert runtime_api.call({"type": "codex"}).status_code == 200


def test_the_deny_list_does_not_block_a_switch_to_claude_code(runtime_api):
    runtime_api.state["runtime"] = "codex"
    runtime_api.state["guardrails"] = {"disallowed_tools": ["Bash"]}
    assert runtime_api.call({"type": "claude-code"}).status_code == 200


# PUT /guardrails on an agent already on codex: the same refusal, so a tool
# Codex cannot enforce is never stored and silently not enforced.

def _put_guardrails(monkeypatch, runtime, body):
    import routers.agent_config as ac
    import services.agent_service.tool_access as tool_access
    from models import User

    container = SimpleNamespace(status="running", labels={"trinity.agent-runtime": runtime})
    monkeypatch.setattr(ac, "get_agent_container", lambda name: container)
    monkeypatch.setattr(ac, "assert_agent_owner", lambda *a, **k: None)
    stored = []
    monkeypatch.setattr(tool_access, "apply_guardrails_put",
                        lambda name, cleaned: stored.append(cleaned) or cleaned)
    user = User(id=1, username="alice", email="alice@example.com", role="user")
    return asyncio.run(ac.set_agent_guardrails(AGENT, body, current_user=user)), stored


@pytest.mark.parametrize("tools", [["Bash"], ["WebSearch", "Write"]])
def test_put_guardrails_refuses_an_unenforceable_tool_on_a_codex_agent(monkeypatch, tools):
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as err:
        _put_guardrails(monkeypatch, "codex", {"disallowed_tools": tools})
    assert err.value.status_code == 409
    assert "disallowed_tools cannot be enforced" in err.value.detail


def test_put_guardrails_still_stores_what_codex_can_enforce(monkeypatch):
    _, stored = _put_guardrails(monkeypatch, "codex", {"disallowed_tools": ["WebSearch"]})
    assert stored == [{"disallowed_tools": ["WebSearch"]}]
    _, stored = _put_guardrails(monkeypatch, "codex", {"max_turns_chat": 10})
    assert stored == [{"max_turns_chat": 10}]


def test_put_guardrails_on_a_claude_agent_is_unchanged(monkeypatch):
    _, stored = _put_guardrails(monkeypatch, "claude-code", {"disallowed_tools": ["Bash"]})
    assert stored == [{"disallowed_tools": ["Bash"]}]
