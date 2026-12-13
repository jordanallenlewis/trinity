# mcp: permissions.ts (get_agent_capability_grants → GET /capability-grants, read-only, ent#991); schedules.ts (get_agent_autonomy / set_agent_autonomy → GET / PUT /autonomy, #4902 — the PUT stays require_person + owner-or-admin, and the tool is listed to a person's user key only); agents.ts (get_agent_run_limits → GET /guardrails run_limits, set_agent_run_limits → PUT /run-limits, trinity-enterprise#1512 — the PUT keeps the guardrails gate, and the set tool is listed to a person's user key only); everything else — the owner configuration surface (timeout / resources / capabilities / tool access — trinity-enterprise#341: no tool reads or writes a profile, agent self-selection is a later grant) and the capability-grant PUT — is a grant, not a use; deliberately unexposed (Invariant #8)
"""Per-agent configuration endpoints: api-key, autonomy, read-only, tool access, resources, capabilities, capacity, timeout, runtime."""
import asyncio
import logging
import os
import re

from fastapi import APIRouter, Depends, HTTPException, Request

from models import (
    User, AgentCapacityUpdate, PublicChannelModelUpdate,
    AgentCapabilityGrant, AgentCapabilityGrants, CapabilityGrantRequest, SkillManagerGrantResult,
    AgentRuntimeUpdate,
)
from database import db
from dependencies import (
    row_is_viewers,
    viewer_row_scope,
    require_person_or_capability,
    require_admin,
    assert_interactive_admin,
    OwnedAgentByName,
    get_current_user,
    AuthorizedAgentByName,
    assert_agent_access,
    assert_agent_owner,
    require_person,
)
from services import settings_service
from services.agent_model_service import resolve_default_model
from services.docker_service import get_agent_container
from services.agent_service import (
    get_agent_api_key_setting_logic,
    update_agent_api_key_setting_logic,
    get_autonomy_status_logic,
    set_autonomy_status_logic,
)
from services.platform_audit_service import platform_audit_service, AuditEventType

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/agents", tags=["agents"])


# ============================================================================
# API Key Settings Endpoints
# ============================================================================

@router.get("/{agent_name}/api-key-setting")
async def get_agent_api_key_setting(
    agent_name: str,
    request: Request,
    current_user: User = Depends(get_current_user)
):
    """Get the API key setting for an agent."""
    return await get_agent_api_key_setting_logic(agent_name, current_user)


@router.put("/{agent_name}/api-key-setting")
async def update_agent_api_key_setting(
    agent_name: str,
    request: Request,
    body: dict,
    current_user: User = Depends(require_person)
):
    """Update the API key setting for an agent."""
    return await update_agent_api_key_setting_logic(agent_name, body, current_user, request)


# ============================================================================
# Autonomy Mode Endpoints (per-agent)
# ============================================================================

@router.get("/{agent_name}/autonomy")
async def get_agent_autonomy_status(
    agent_name: str,
    current_user: User = Depends(get_current_user)
):
    """Get the autonomy status for an agent."""
    return await get_autonomy_status_logic(agent_name, current_user)


@router.put("/{agent_name}/autonomy")
async def set_agent_autonomy_status(
    agent_name: str,
    body: dict,
    request: Request,
    current_user: User = Depends(require_person)
):
    """
    Set the autonomy status for an agent.

    Person-only (#2996): autonomy decides whether the agent's cron schedules
    fire unattended — a grant, so an agent- or system-scoped key is refused
    before the owner check, whatever agent it addresses.

    Body:
    - enabled: True to enable autonomy, False to disable

    When autonomy is enabled, all schedules for the agent are enabled.
    When disabled, all schedules are paused.
    """
    result = await set_autonomy_status_logic(agent_name, body, current_user)

    await platform_audit_service.log(
        event_type=AuditEventType.CONFIGURATION,
        event_action="autonomy_toggle",
        source="api",
        actor_user=current_user,
        actor_ip=request.client.host if request.client else None,
        target_type="agent",
        target_id=agent_name,
        endpoint=request.scope["path"],
        request_id=getattr(request.state, "request_id", None),
        details={"enabled": bool(body.get("enabled"))},
    )

    return result


# ============================================================================
# Read-Only Mode Endpoints
# ============================================================================

@router.get("/{agent_name}/read-only")
async def get_agent_read_only_status(
    agent_name: str,
    current_user: User = Depends(get_current_user)
):
    """
    Get the read-only mode status for an agent.

    Returns:
    - enabled: Whether read-only mode is enabled
    - config: Current configuration with blocked_patterns and allowed_patterns
    """
    from services.agent_service.read_only import get_read_only_status_logic
    return await get_read_only_status_logic(agent_name, current_user)


@router.put("/{agent_name}/read-only")
async def set_agent_read_only_status(
    agent_name: str,
    body: dict,
    request: Request,
    current_user: User = Depends(require_person_or_capability("agents.manage", self_person_only=True))
):
    """
    The header and list Read-only toggle: a shortcut to the Strict read-only
    tool-access profile (trinity-enterprise#341).

    Body:
    - enabled: True selects Strict read-only; False returns to the profile it
      came from (409 when read-only belongs to another profile)
    - config: Optional dict with 'blocked_patterns' and 'allowed_patterns' lists

    When the read-only layer is on, the agent cannot modify files matching
    blocked patterns. Files matching allowed patterns can still be written
    (e.g., content/, output/).
    """
    from services.agent_service.read_only import set_read_only_status_logic
    return await set_read_only_status_logic(agent_name, body, current_user, request)


# ============================================================================
# Tool access (GUARD-008, trinity-enterprise#341)
# ============================================================================

@router.get("/{agent_name}/tool-access")
async def get_agent_tool_access(agent_name: OwnedAgentByName):
    """The agent's tool-access profile, the five cards with their per-runtime
    coverage, and whether a restart is waiting. Owner tier: it shows Custom's
    remembered list."""
    from services.agent_service.tool_access import get_tool_access_logic
    return await get_tool_access_logic(agent_name)


@router.put("/{agent_name}/tool-access")
async def set_agent_tool_access(
    agent_name: str,
    body: dict,
    request: Request,
    current_user: User = Depends(require_person_or_capability("agents.manage", self_person_only=True)),
):
    """Select a tool-access profile. Body: `{profile, custom?: {read_only,
    disallowed_tools}}`. Owner-only (or another agent holding `agents.manage`,
    never the agent on itself); the system agent is refused. The read-only
    layer applies now, the tool list on restart (`restart_required`)."""
    assert_agent_owner(current_user, agent_name, detail="Only agent owners can change tool access")
    from services.agent_service.tool_access import set_tool_access_logic
    return await set_tool_access_logic(agent_name, body, current_user, request)


# ============================================================================
# Resource Limits Endpoints
# ============================================================================

@router.get("/{agent_name}/resources")
async def get_agent_resources(
    agent_name: str,
    current_user: User = Depends(get_current_user)
):
    """
    Get the resource limits for an agent.

    Returns:
    - memory: Memory limit (e.g., "4g", "8g", "16g") or null if using template default
    - cpu: CPU limit (e.g., "2", "4", "8") or null if using template default
    - current_memory: Current container memory limit
    - current_cpu: Current container CPU limit
    """
    # Check access
    assert_agent_access(current_user, agent_name)

    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    # Get DB limits (may be None)
    db_limits = db.get_resource_limits(agent_name)

    # Get current container limits from labels
    labels = container.attrs.get("Config", {}).get("Labels", {})
    current_memory = labels.get("trinity.memory", "4g")
    current_cpu = labels.get("trinity.cpu", "2")

    return {
        "memory": db_limits.get("memory") if db_limits else None,
        "cpu": db_limits.get("cpu") if db_limits else None,
        "current_memory": current_memory,
        "current_cpu": current_cpu
    }


@router.put("/{agent_name}/resources")
async def set_agent_resources(
    agent_name: str,
    body: dict,
    request: Request,
    current_user: User = Depends(require_person_or_capability("agents.manage"))
):
    """
    Set the resource limits for an agent.

    Body:
    - memory: Memory limit (e.g., "4g", "8g", "16g") or null to use template default
    - cpu: CPU limit (e.g., "2", "4", "8") or null to use template default

    Changes take effect on next agent restart.

    Valid memory values: 1g, 2g, 4g, 8g, 16g, 32g
    Valid CPU values: 1, 2, 4, 8, 16
    """
    # Only owners can change resources
    assert_agent_owner(current_user, agent_name, detail="Only owners can change resource limits")

    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    memory = body.get("memory")
    cpu = body.get("cpu")

    # Validate memory format
    valid_memory = ["1g", "2g", "4g", "8g", "16g", "32g", "64g"]
    if memory and memory not in valid_memory:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid memory value. Must be one of: {', '.join(valid_memory)}"
        )

    # Validate CPU format
    valid_cpu = ["1", "2", "4", "8", "16"]
    if cpu and cpu not in valid_cpu:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid CPU value. Must be one of: {', '.join(valid_cpu)}"
        )

    # Update database
    db.set_resource_limits(agent_name, memory=memory, cpu=cpu)

    # Check if restart is needed
    labels = container.attrs.get("Config", {}).get("Labels", {})
    current_memory = labels.get("trinity.memory", "4g")
    current_cpu = labels.get("trinity.cpu", "2")

    restart_needed = (
        (memory and memory != current_memory) or
        (cpu and cpu != current_cpu)
    )

    await platform_audit_service.log(
        event_type=AuditEventType.CONFIGURATION,
        event_action="resource_limits",
        source="api",
        actor_user=current_user,
        actor_ip=request.client.host if request.client else None,
        target_type="agent",
        target_id=agent_name,
        endpoint=request.scope["path"],
        request_id=getattr(request.state, "request_id", None),
        details={
            "memory": memory,
            "cpu": cpu,
            "previous_memory": current_memory,
            "previous_cpu": current_cpu,
        },
    )

    return {
        "message": "Resource limits updated",
        "memory": memory,
        "cpu": cpu,
        "restart_needed": restart_needed
    }


# ============================================================================
# Full Capabilities Endpoints (Container Security)
# ============================================================================

@router.get("/{agent_name}/capabilities")
async def get_agent_capabilities(
    agent_name: AuthorizedAgentByName,
):
    """
    Get the capabilities setting for an agent.

    Read access is enforced by AuthorizedAgentByName (uniform 404 for a
    non-existent OR inaccessible agent), closing the prior authz hole and the
    404-vs-200 existence oracle where any authenticated user could read a
    running agent's config (#186).

    Returns:
    - full_capabilities: True if agent has full Docker capabilities (apt-get works)
    - current_full_capabilities: Current container setting

    When full_capabilities=True:
    - Container runs with Docker default capabilities
    - Can install packages with apt-get
    - Can use sudo

    When full_capabilities=False (default):
    - Container runs with restricted capabilities
    - More secure but cannot install packages
    """
    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    # Get DB setting
    db_full_caps = db.get_full_capabilities(agent_name)

    # Get current container setting from labels
    labels = container.attrs.get("Config", {}).get("Labels", {})
    current_full_caps = labels.get("trinity.full-capabilities", "false").lower() == "true"

    return {
        "full_capabilities": db_full_caps,
        "current_full_capabilities": current_full_caps
    }


@router.put("/{agent_name}/capabilities")
async def set_agent_capabilities(
    agent_name: str,
    body: dict,
    current_user: User = Depends(require_person)
):
    """
    Set the capabilities for an agent.

    Body:
    - full_capabilities: True for full Docker capabilities, False for restricted (secure)

    Note: Agent must be restarted for changes to take effect.
    The container label is updated on restart.
    """
    # Only owners can change capabilities
    assert_agent_owner(current_user, agent_name, detail="Only owners can change capabilities")

    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    full_caps = body.get("full_capabilities")
    if full_caps is None:
        raise HTTPException(status_code=400, detail="full_capabilities is required")

    if not isinstance(full_caps, bool):
        raise HTTPException(status_code=400, detail="full_capabilities must be a boolean")

    # Update database
    db.set_full_capabilities(agent_name, full_caps)

    # Update container label (will be applied on restart/recreate)
    labels = container.attrs.get("Config", {}).get("Labels", {})
    current_full_caps = labels.get("trinity.full-capabilities", "false").lower() == "true"

    restart_needed = full_caps != current_full_caps

    return {
        "message": "Capabilities updated",
        "full_capabilities": full_caps,
        "restart_needed": restart_needed
    }


# ============================================================================
# Parallel Capacity Endpoints (CAPACITY-001)
# ============================================================================

@router.get("/{agent_name}/capacity")
async def get_agent_capacity(
    agent_name: str,
    current_user: User = Depends(get_current_user)
):
    """
    Get the parallel execution capacity and current slot usage for an agent.

    Returns:
    - agent_name: Name of the agent
    - max_parallel_tasks: Stored, editable per-agent cap (1..fleet ceiling)
    - ceiling: Admin-set fleet-wide ceiling (#506)
    - effective_max_parallel_tasks: min(stored, ceiling) — the runtime limit
    - active_slots: Number of currently running executions
    - available_slots: Remaining capacity (computed from the effective cap)
    - slots: List of active slot details
    """
    from db_models import AgentCapacity, SlotInfo
    from services.capacity_manager import get_capacity_manager
    from services.settings_service import (
        get_max_parallel_tasks_ceiling,
        clamp_to_ceiling,
    )

    # Check access
    assert_agent_access(current_user, agent_name)

    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    # Get max_parallel_tasks from database (stored, editable per-agent value).
    max_tasks = db.get_max_parallel_tasks(agent_name)

    # #506: two-tier model — the stored value is clamped to the fleet ceiling
    # at runtime. Surface ceiling + effective so the owner panel (which can't
    # call the admin settings GET) renders the bound and a "exceeds ceiling"
    # warning from this one call.
    ceiling = get_max_parallel_tasks_ceiling()
    effective = clamp_to_ceiling(max_tasks)

    # CAPACITY-CONSOLIDATE (#428): per-agent slot state via CapacityManager.
    # get_slot_state clamps internally, so available_slots is already computed
    # from the effective cap (available + active == effective).
    capacity = get_capacity_manager()
    slot_state = await capacity.get_slot_state(agent_name, max_tasks)

    # ent#875: a slot carries the first 100 characters of the prompt that holds it
    # and that turn's execution id. A share holder sees only the slots their own
    # turns hold; the counts below (`active_slots`, `available_slots`) are numbers,
    # not text, so they keep describing the whole agent.
    scope = viewer_row_scope(current_user, agent_name)

    def _visible(slot) -> bool:
        if scope is None:
            return True
        row = db.get_execution(slot.execution_id)
        return bool(row) and getattr(row, "agent_name", None) == agent_name and row_is_viewers(
            scope, getattr(row, "source_user_id", None)
        )

    # Convert to response model
    slots = [
        SlotInfo(
            slot_number=s.slot_number,
            execution_id=s.execution_id,
            started_at=s.started_at,
            message_preview=s.message_preview,
            duration_seconds=s.duration_seconds
        )
        for s in slot_state.slots
        if _visible(s)
    ]

    return AgentCapacity(
        agent_name=agent_name,
        max_parallel_tasks=max_tasks,
        ceiling=ceiling,
        effective_max_parallel_tasks=effective,
        active_slots=slot_state.active_slots,
        available_slots=slot_state.available_slots,
        slots=slots
    )


@router.put("/{agent_name}/capacity")
async def set_agent_capacity(
    agent_name: str,
    body: AgentCapacityUpdate,
    current_user: User = Depends(require_person)
):
    """
    Set the parallel execution capacity for an agent.

    Body:
    - max_parallel_tasks: Maximum parallel tasks (1..fleet ceiling, #506)

    Only agent owners can modify capacity settings. The upper bound is the
    admin-set fleet ceiling (default 10), not a hardcoded 10.
    """
    from services.settings_service import get_max_parallel_tasks_ceiling

    # Only owners can change capacity
    assert_agent_owner(current_user, agent_name, detail="Only owners can change capacity settings")

    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    max_tasks = body.max_parallel_tasks

    # #506: validate against the admin-configured fleet ceiling, not a
    # hardcoded 10. Owners pick a per-agent value within the ceiling.
    ceiling = get_max_parallel_tasks_ceiling()
    if not isinstance(max_tasks, int) or max_tasks < 1 or max_tasks > ceiling:
        raise HTTPException(
            status_code=400,
            detail=f"max_parallel_tasks must be an integer between 1 and {ceiling}"
        )

    # Update database
    success = db.set_max_parallel_tasks(agent_name, max_tasks)
    if not success:
        raise HTTPException(status_code=500, detail="Failed to update capacity")

    return {
        "message": "Capacity updated",
        "agent_name": agent_name,
        "max_parallel_tasks": max_tasks
    }


# ============================================================================
# Execution Timeout Endpoints (TIMEOUT-001)
# ============================================================================

@router.get("/{agent_name}/timeout")
async def get_agent_timeout(
    agent_name: AuthorizedAgentByName,
):
    """
    Get the execution timeout setting for an agent.

    Read access enforced by AuthorizedAgentByName (uniform 404) — closes the
    open-GET authz hole + existence oracle (#186).

    Returns:
    - execution_timeout_seconds: Timeout in seconds (default 900 = 15 minutes)

    All execution paths (task API, chat, scheduler, MCP, paid endpoints) use
    this value when no explicit timeout is provided in the request.
    """
    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    timeout_seconds = db.get_execution_timeout(agent_name)

    return {
        "agent_name": agent_name,
        "execution_timeout_seconds": timeout_seconds,
        "execution_timeout_minutes": timeout_seconds // 60,
    }


@router.put("/{agent_name}/timeout")
async def set_agent_timeout(
    agent_name: str,
    body: dict,
    current_user: User = Depends(require_person_or_capability("agents.manage"))
):
    """
    Set the execution timeout for an agent.

    Body:
    - execution_timeout_seconds: Timeout in seconds (60-7200, i.e., 1 min to 2 hours)

    Applies to new runs. Runs already in progress keep their current limit;
    queued pull-dispatched jobs with a longer timeout are cut to this one
    when they start.

    Only agent owners can modify timeout settings.
    """
    # Only owners can change timeout
    assert_agent_owner(current_user, agent_name, detail="Only owners can change timeout settings")

    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    timeout_seconds = body.get("execution_timeout_seconds")
    if timeout_seconds is None:
        raise HTTPException(status_code=400, detail="execution_timeout_seconds is required")

    # Validate range: 1 minute to 2 hours
    if not isinstance(timeout_seconds, int) or timeout_seconds < 60 or timeout_seconds > 7200:
        raise HTTPException(
            status_code=400,
            detail="execution_timeout_seconds must be an integer between 60 and 7200 (1 min to 2 hours)"
        )

    # #929 Approach A: the agent cap is the schedule ceiling, so refuse to
    # lower it below any active schedule's timeout. Caller must either raise
    # the cap above the affected schedules or shrink those schedules first.
    blocking_schedules = db.find_active_schedules_exceeding_timeout(
        agent_name, timeout_seconds
    )
    if blocking_schedules:
        max_blocking = max(s["timeout_seconds"] for s in blocking_schedules)
        raise HTTPException(
            status_code=400,
            detail={
                "error": "agent_timeout_below_active_schedules",
                "message": (
                    f"Cannot lower agent timeout to {timeout_seconds}s — "
                    f"{len(blocking_schedules)} active schedule(s) on '{agent_name}' "
                    f"have timeout_seconds up to {max_blocking}s. Edit those "
                    f"schedules first, then retry."
                ),
                "requested_seconds": timeout_seconds,
                "max_schedule_timeout_seconds": max_blocking,
                "blocking_schedules": blocking_schedules,
            },
        )

    # Update database
    success = db.set_execution_timeout(agent_name, timeout_seconds)
    if not success:
        raise HTTPException(status_code=500, detail="Failed to update timeout")

    return {
        "message": "Timeout updated",
        "agent_name": agent_name,
        "execution_timeout_seconds": timeout_seconds,
        "execution_timeout_minutes": timeout_seconds // 60,
    }


# ============================================================================
# Public-Channel Model Override (#894)
# ============================================================================

@router.get("/{agent_name}/public-channel-model")
async def get_public_channel_model(
    agent_name: AuthorizedAgentByName,
):
    """Get the per-agent model override for public-facing channels (#894).

    Read access enforced by AuthorizedAgentByName (uniform 404) — closes the
    open-GET authz hole + existence oracle (#186).

    Public-facing = public chat link, Slack/Telegram/WhatsApp channels, and x402
    paid chat. The override is owner-set; NULL means inherit the platform
    default. Returns the raw override, the resolved (effective) model, and the
    selectable list.
    """
    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    override = db.get_public_channel_model(agent_name)
    platform_default = settings_service.get_platform_default_model()
    # ent#1202: with no override a public turn runs on the agent's own model
    # first, then the platform default — the same resolver the turn uses.
    inherited = resolve_default_model(agent_name).model
    return {
        "agent_name": agent_name,
        "public_channel_model": override,                       # None = inherit
        "resolved_model": override or inherited or platform_default,
        "is_overridden": override is not None,
        "platform_default": platform_default,
        "available_models": sorted(settings_service.PUBLIC_CHANNEL_MODELS),
    }


@router.put("/{agent_name}/public-channel-model")
async def set_public_channel_model(
    agent_name: str,
    body: PublicChannelModelUpdate,
    request: Request,
    current_user: User = Depends(require_person_or_capability("agents.manage")),
):
    """Set or clear the per-agent public-channel model override (owner-only, #894).

    A null/empty ``model`` clears the override (inherit the platform default);
    a non-empty value must be a currently-selectable model (422 otherwise).
    """
    assert_agent_owner(current_user, agent_name, detail="Only owners can change the public-channel model")

    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    model = (body.model or "").strip() or None
    if model is not None and not settings_service.is_valid_public_channel_model(model):
        raise HTTPException(
            status_code=422,
            detail={
                "error": "invalid_public_channel_model",
                "message": f"{model!r} is not a selectable public-channel model.",
                "available_models": sorted(settings_service.PUBLIC_CHANNEL_MODELS),
            },
        )

    if not db.set_public_channel_model(agent_name, model):
        raise HTTPException(status_code=500, detail="Failed to update public-channel model")

    await platform_audit_service.log(
        event_type=AuditEventType.CONFIGURATION,
        event_action="update_public_channel_model",
        source="api",
        actor_user=current_user,
        actor_ip=request.client.host if request.client else None,
        target_type="agent",
        target_id=agent_name,
        endpoint=request.scope["path"],
        request_id=getattr(request.state, "request_id", None),
        details={"public_channel_model": model},  # None = cleared
    )

    platform_default = settings_service.get_platform_default_model()
    inherited = None if model else resolve_default_model(agent_name).model  # ent#1202
    return {
        "message": "Public-channel model updated",
        "agent_name": agent_name,
        "public_channel_model": model,
        "resolved_model": model or inherited or platform_default,
        "is_overridden": model is not None,
    }


# ============================================================================
# Guardrails (GUARD-001)
# ============================================================================

# trinity-enterprise#1512: one set of bounds for this route, a template's and a
# manifest's `run_limits:` (utils/run_limits.py).
from utils.run_limits import BOUNDS as _RUN_LIMIT_BOUNDS
_GUARDRAILS_NUMBER_BOUNDS = dict(_RUN_LIMIT_BOUNDS)
_GUARDRAILS_LIST_FIELDS = ("extra_bash_deny", "extra_path_deny", "disallowed_tools")
# Same contract as the tool-access Custom editor (tool_access_profiles.MAX_*,
# trinity-enterprise#341; a parity test holds them equal).
_GUARDRAILS_MAX_LIST = 50
_GUARDRAILS_MAX_STRING = 256


def _validate_guardrails_payload(body: dict) -> dict:
    """Whitelist + sanitise guardrails override payload.

    Per-agent overrides are intentionally narrow: numeric caps and literal
    substring lists only. Regex patterns and credential scanners stay in the
    platform baseline — agents cannot extend them. Returns the cleaned dict
    (empty dict means "clear overrides, inherit baseline").
    """
    if body is None:
        return {}
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Body must be a JSON object")

    cleaned: dict = {}
    for field, (lo, hi) in _GUARDRAILS_NUMBER_BOUNDS.items():
        if field not in body:
            continue
        value = body[field]
        if not isinstance(value, int) or isinstance(value, bool) or not (lo <= value <= hi):
            raise HTTPException(
                status_code=400,
                detail=f"{field} must be an integer between {lo} and {hi}",
            )
        cleaned[field] = value

    for field in _GUARDRAILS_LIST_FIELDS:
        if field not in body:
            continue
        value = body[field]
        if not isinstance(value, list):
            raise HTTPException(status_code=400, detail=f"{field} must be a list of strings")
        if len(value) > _GUARDRAILS_MAX_LIST:
            raise HTTPException(
                status_code=400,
                detail=f"{field} exceeds maximum of {_GUARDRAILS_MAX_LIST} entries",
            )
        for item in value:
            if not isinstance(item, str) or not item or len(item) > _GUARDRAILS_MAX_STRING:
                raise HTTPException(
                    status_code=400,
                    detail=f"{field} entries must be non-empty strings up to {_GUARDRAILS_MAX_STRING} chars",
                )
        cleaned[field] = value

    # ent#926: may channel and public-link visitors' turns use the shell (and run
    # on Gemini/Codex)? Read live per turn by turn_tier_service; absent = on.
    if "visitor_shell" in body:
        if not isinstance(body["visitor_shell"], bool):
            raise HTTPException(status_code=400, detail="visitor_shell must be true or false")
        cleaned["visitor_shell"] = body["visitor_shell"]

    return cleaned


@router.get("/{agent_name}/guardrails")
async def get_agent_guardrails(
    agent_name: AuthorizedAgentByName,
):
    """Return per-agent guardrails overrides (empty object if none configured).

    Read access enforced by AuthorizedAgentByName (uniform 404) — closes the
    open-GET authz hole + existence oracle (#186).
    """
    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    # trinity-enterprise#341: the profile id only — Custom's remembered list is
    # owner-tier (GET /tool-access); this read is access-tier.
    from services.tool_access_profiles import public_guardrails_view
    from utils import run_limits
    stored = db.get_guardrails_config(agent_name)
    labels = (getattr(container, "attrs", None) or {}).get("Config", {}).get("Labels") or {}
    return {
        "agent_name": agent_name,
        "guardrails": public_guardrails_view(stored),
        # trinity-enterprise#1512: value + source per limit, and whether this
        # agent's runtime enforces the turn limits at all.
        "run_limits": run_limits.view(stored, labels.get("trinity.agent-runtime")),
    }


@router.put("/{agent_name}/guardrails")
async def set_agent_guardrails(
    agent_name: str,
    body: dict,
    current_user: User = Depends(require_person_or_capability("agents.manage", self_person_only=True)),
):
    """Set per-agent guardrails overrides. Owner-only. Requires container
    recreation to take effect (the runtime config file is written during
    startup). An empty object clears all overrides."""
    assert_agent_owner(current_user, agent_name, detail="Only agent owners can change guardrails settings")

    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    cleaned = _validate_guardrails_payload(body)
    # Codex 1c: on an agent already running codex, a disallowed tool Codex has
    # no toggle for would be stored and silently not enforced. Refuse it the
    # way the runtime switch does.
    try:
        runtime = container.labels.get("trinity.agent-runtime") or ""
    except Exception:
        runtime = ""
    if runtime == "codex":
        unenforceable = [t for t in (cleaned.get("disallowed_tools") or [])
                         if t not in _CODEX_ENFORCED_DISALLOWED]
        if unenforceable:
            raise HTTPException(
                status_code=409,
                detail=(
                    "disallowed_tools cannot be enforced on the codex runtime: "
                    f"{', '.join(str(t) for t in unenforceable)}. Switch the agent "
                    "back to its Claude runtime first, or leave them out."
                ),
            )
    # trinity-enterprise#341: the stored tool-access profile is kept (never
    # taken from the body), and once one is stored the tool list belongs to it.
    from services.agent_service.tool_access import apply_guardrails_put
    stored = apply_guardrails_put(agent_name, cleaned)

    return {
        "message": "Guardrails updated (restart agent to apply)",
        "agent_name": agent_name,
        "guardrails": stored,
    }


@router.put("/{agent_name}/run-limits")
async def set_agent_run_limits(
    agent_name: str,
    body: dict,
    request: Request,
    current_user: User = Depends(require_person_or_capability("agents.manage", self_person_only=True)),
):
    """Set an agent's run limits alone (trinity-enterprise#1512): turns for a
    task, turns for a chat, time limit. Unlike PUT /guardrails, every other
    guardrail is kept. A turn limit below the platform default is raised to it
    and the answer says so (`raised`, operator ruling 2026-12-05). Same gate as
    PUT /guardrails; applies on the agent's next restart."""
    assert_agent_owner(current_user, agent_name, detail="Only agent owners can change run limits")

    container = await asyncio.to_thread(get_agent_container, agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")

    from utils import run_limits
    from services.agent_service.tool_access import apply_run_limits_put
    try:
        limits = run_limits.parse_set(body, f"Agent '{agent_name}'")
    except run_limits.RunLimitsError as e:
        raise HTTPException(status_code=422, detail={"code": e.code, "message": e.message})
    raised = run_limits.raised(limits)
    applied = run_limits.floored(limits)
    before = await asyncio.to_thread(db.get_guardrails_config, agent_name)
    before = before if isinstance(before, dict) else {}
    stored = apply_run_limits_put(agent_name, applied)
    # The route a granted agent key and the assistant also reach: say who
    # changed which limit, from what (trinity-enterprise#1512).
    await platform_audit_service.log(
        event_type=AuditEventType.CONFIGURATION,
        event_action="run_limits",
        source="api",
        actor_user=current_user,
        actor_ip=request.client.host if request.client else None,
        target_type="agent",
        target_id=agent_name,
        endpoint=request.scope["path"],
        request_id=getattr(request.state, "request_id", None),
        details={
            "set": applied,
            "previous": {f: before.get(f) for f in applied},
            "raised": raised,
        },
    )
    labels = (getattr(container, "attrs", None) or {}).get("Config", {}).get("Labels") or {}
    message = "Run limits updated. They apply when the agent next restarts."
    if raised:
        message += (f" A turn limit cannot be set below the platform default here, so it was "
                    f"raised: {run_limits.raised_listing(raised)}.")
    return {
        "message": message,
        "agent_name": agent_name,
        "restart_required": True,
        "raised": raised,
        "run_limits": run_limits.view(stored, labels.get("trinity.agent-runtime")),
    }


# ============================================================================
# Self-change permissions (trinity-enterprise#164; the Settings view is ent#756)
# ============================================================================

@router.get("/{agent_name}/capability-grants", response_model=AgentCapabilityGrants)
async def list_agent_capability_grants(agent_name: OwnedAgentByName):
    """Which self-change permissions this agent holds — all five, held or not,
    with who granted each and when. Visible to the owner (and admins); never
    to the agent's other users."""
    from db.capability_grants import CAPABILITIES
    held = {g["capability"]: g for g in db.list_agent_capabilities(agent_name)}
    return AgentCapabilityGrants(agent_name=agent_name, grants=[
        AgentCapabilityGrant(capability=c, granted=c in held,
                             granted_by=(held.get(c) or {}).get("granted_by"),
                             granted_at=(held.get(c) or {}).get("granted_at"))
        for c in sorted(CAPABILITIES)
    ])


@router.put("/{agent_name}/capability-grants/{capability}", response_model=SkillManagerGrantResult)
async def set_agent_capability_grant(
    agent_name: str,
    capability: str,
    body: CapabilityGrantRequest,
    request: Request,
    admin_user: User = Depends(require_admin),
):
    """Grant or revoke one self-change permission (ent#164). The GRANT half of
    grant-vs-use: an admin in a signed-in session only — never a key, never an
    agent, and answering a `permission-request` ask does not do it. Idempotent
    both ways; every change is audited."""
    assert_interactive_admin(admin_user)  # the one spelling of the grant gate (ent#1030)
    from services import capability_grant_service
    from services.capability_grant_service import CapabilityGrantRefused

    try:
        result = capability_grant_service.set_grant(
            agent_name, capability, body.granted, admin_user.username)
    except CapabilityGrantRefused as e:
        raise HTTPException(status_code=e.status_code, detail=e.as_detail())
    if result["changed"]:
        # One verb per capability whichever door granted it (#3236 review);
        # the shared helper is what keeps this door and the manifest's equal.
        await capability_grant_service.audit_grant_change(
            agent_name, capability, body.granted, admin_user, request=request,
            log=platform_audit_service.log)
    return SkillManagerGrantResult(**result)


# ============================================================================
# Determinity: post-creation runtime switch (upstream docs: "a post-creation
# runtime-switch endpoint is planned"). Admin-only, idle-only, in-place
# recreate: the workspace volume, schedules, permissions, tags, MCP key and
# shared folders stay, because a recreate keeps the container's mounts and the
# DB rows are not touched. The runtime is read from the container (label
# `trinity.agent-runtime`, env `AGENT_RUNTIME`), so a switch is a recreate.
# ============================================================================

# Runtimes a switch may target. `gemini-cli` is refused for now: nothing in
# this fork runs or tests it.
_SWITCHABLE_RUNTIMES = ("claude-code", "codex")
# Where the shared, rotating Codex auth directory is mounted in the container.
# A directory, never the file: later Codex releases rewrite auth.json by a
# rename inside its directory, and a rename breaks a single-file bind mount.
CODEX_AUTH_MOUNT = "/opt/trinity/codex-auth"
CODEX_AUTH_FILE = f"{CODEX_AUTH_MOUNT}/auth.json"
# Run inside the switched container as the agent user (uid 1000): the shared
# file must be readable and writable (token refresh) and its directory writable
# (a rename-based refresh). On the host that is a POSIX ACL on both.
_SHARED_AUTH_PROBE = ["sh", "-c", 'test -r "$1" && test -w "$1" && test -w "$2"',
                      "sh", CODEX_AUTH_FILE, CODEX_AUTH_MOUNT]
# A model id reaches the CLI argv (`-m <id>`) and the env, so it is held to a
# plain id: no leading dash, no spaces, no shell or TOML characters.
_RUNTIME_MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")


# Claude tool names Codex can enforce (web search is off in `codex exec`). Must
# equal docker/base-image/agent_server/services/codex_guardrails.py
# CODEX_ENFORCED_DISALLOWED (pinned by a test). Any other disallowed tool has
# no Codex toggle, so an agent that has one is not switched to codex.
_CODEX_ENFORCED_DISALLOWED = frozenset({"WebSearch"})


def _codex_shared_auth_dir() -> str:
    """Host directory holding the one shared Codex auth.json (backend env)."""
    return (os.environ.get("CODEX_SHARED_AUTH_DIR") or "").strip()


@router.put("/{agent_name}/runtime")
async def set_agent_runtime(
    agent_name: str,
    body: AgentRuntimeUpdate,
    request: Request,
    current_user: User = Depends(require_admin),
):
    """Switch an agent's execution runtime after creation (interactive admin).

    A GRANT, not a use: on the codex runtime the Claude hooks (Bash deny-list,
    credential-file protection, leak scan) and turn caps do not run, so the
    switch is gated like the capability-grant route (ent#1030): an admin in a
    signed-in session. An agent key, the system key and an admin's own MCP
    key are refused.

    Refuses with 409 while the agent has a running execution (a recreate would
    kill the turn). The container is recreated with ``AGENT_RUNTIME``, the
    ``trinity.agent-runtime`` label and ``AGENT_RUNTIME_MODEL`` set from the
    body; a stopped agent stays stopped. With ``shared_codex_auth`` the host
    directory ``CODEX_SHARED_AUTH_DIR`` is mounted at ``/opt/trinity/codex-auth``;
    any other switch drops that mount. The shared-auth switch needs a running
    agent: after the recreate the agent user must be able to read and write the
    shared file and write its directory, or the switch is undone (previous
    runtime and model, no mount) and refused with 409. Undo: the same call with
    ``{"type": "claude-code"}``.
    """
    assert_interactive_admin(current_user)  # the one spelling of the grant gate (ent#1030)
    import asyncio

    from services.agent_service import recreate_container_with_updated_config
    from services.agent_service.lifecycle import persist_switched_runtime
    from services.docker_service import (
        execute_command_in_container,
        get_agent_runtime,
        read_runtime_model,
    )
    from services.subscription_auto_switch import agent_switch_lock

    runtime = (body.type or "").strip().lower()
    if runtime not in _SWITCHABLE_RUNTIMES:
        raise HTTPException(
            status_code=422,
            detail=f"runtime must be one of {', '.join(_SWITCHABLE_RUNTIMES)}",
        )
    model = (body.model or "").strip() or None
    if model is not None and not _RUNTIME_MODEL_RE.match(model):
        raise HTTPException(status_code=422, detail="model is not a valid model id")
    if runtime == "codex":
        # The Claude hooks and `disallowed_tools` do not run under Codex: an
        # agent whose deny list cannot be enforced there stays where it is.
        disallowed = (db.get_guardrails_config(agent_name) or {}).get("disallowed_tools") or []
        unenforceable = [t for t in disallowed if t not in _CODEX_ENFORCED_DISALLOWED]
        if unenforceable:
            raise HTTPException(
                status_code=409,
                detail=(
                    "disallowed_tools cannot be enforced on the codex runtime: "
                    f"{', '.join(str(t) for t in unenforceable)}. Remove them from the "
                    "agent's tool access first, or keep the agent on its current runtime."
                ),
            )
    binds = None
    if body.shared_codex_auth:
        if runtime != "codex":
            raise HTTPException(status_code=422, detail="shared_codex_auth needs runtime codex")
        auth_dir = _codex_shared_auth_dir()
        if not auth_dir:
            raise HTTPException(
                status_code=503,
                detail="shared Codex auth is not configured (CODEX_SHARED_AUTH_DIR unset)",
            )
        binds = {auth_dir: {"bind": CODEX_AUTH_MOUNT, "mode": "rw"}}

    container = get_agent_container(agent_name)
    if not container:
        raise HTTPException(status_code=404, detail="Agent not found")
    if binds and getattr(container, "status", None) != "running":
        raise HTTPException(
            status_code=409,
            detail="start the agent first: the shared Codex auth check runs inside it",
        )

    # The per-agent switch lock serialises this recreate with a SUB-003
    # credential switch on the same agent. Check-then-recreate, as in
    # subscription_service._restart_connected_agents: a turn admitted between
    # the check and the recreate is killed; the window is the recreate's start.
    async with await agent_switch_lock(agent_name):
        # Read again under the lock: a credential restart that held it may
        # have replaced the container, and the recreate must start from the
        # one that runs now.
        container = get_agent_container(agent_name)
        if not container:
            raise HTTPException(status_code=404, detail="Agent not found")
        if binds and getattr(container, "status", None) != "running":
            raise HTTPException(
                status_code=409,
                detail="start the agent first: the shared Codex auth check runs inside it",
            )
        if db.agent_has_running_execution(agent_name):
            raise HTTPException(
                status_code=409,
                detail="agent has a running execution; retry when it is idle",
            )
        previous = get_agent_runtime(agent_name)
        previous_model = await asyncio.to_thread(read_runtime_model, agent_name)
        owner = db.get_agent_owner(agent_name)
        owner_username = (owner or {}).get("owner_username") or "system"
        await recreate_container_with_updated_config(
            agent_name, container, owner_username,
            runtime=runtime,
            env_overrides={"AGENT_RUNTIME_MODEL": model or ""},
            extra_binds=binds,
            drop_bind_targets=None if binds else {CODEX_AUTH_MOUNT},
            require_running=False,
            preserve_run_state=True,
        )
        if binds:
            switched = get_agent_container(agent_name)
            probe = await execute_command_in_container(
                switched.name, _SHARED_AUTH_PROBE, timeout=20, user="developer",
            ) if switched else {"exit_code": 1}
            if probe.get("exit_code") != 0:
                # Undo before refusing: the agent goes back to what it ran.
                await recreate_container_with_updated_config(
                    agent_name, switched or container, owner_username,
                    runtime=previous,
                    env_overrides={"AGENT_RUNTIME_MODEL": previous_model or ""},
                    drop_bind_targets={CODEX_AUTH_MOUNT},
                    require_running=False,
                    preserve_run_state=True,
                )
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "shared Codex auth is not usable by the agent user (uid 1000): "
                        "it needs read and write on auth.json and write on its "
                        "directory (POSIX ACL on the host, e.g. setfacl -m u:1000:rwx "
                        "on the directory and u:1000:rw on the file). The switch was "
                        f"undone; the agent runs {previous} again."
                    ),
                )
        # Record the switch where a rebuild of a removed container reads it.
        persisted = await persist_switched_runtime(
            agent_name, runtime, model)

    await platform_audit_service.log(
        event_type=AuditEventType.CONFIGURATION,
        event_action="update_agent_runtime",
        source="api",
        actor_user=current_user,
        actor_ip=request.client.host if request.client else None,
        target_type="agent",
        target_id=agent_name,
        endpoint=request.scope["path"],
        request_id=getattr(request.state, "request_id", None),
        details={
            "previous_runtime": previous,
            "runtime": runtime,
            "model": model,
            "shared_codex_auth": bool(binds),
            "recorded_in_template": persisted,
        },
    )
    return {
        "agent_name": agent_name,
        "previous_runtime": previous,
        "runtime": runtime,
        "model": model,
        "shared_codex_auth": bool(binds),
    }
