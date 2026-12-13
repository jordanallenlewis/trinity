import { ref, computed, watch } from 'vue'
import { useFleetGridStore } from '@/stores/fleetGrid'
import { useNetworkStore } from '@/stores/network'
import {
  CELL_W,
  CELL_H,
  GAP_X,
  GAP_Y,
  COORD_LIMIT,
  cellXY,
  layoutBBox,
} from '@/utils/gridLayout'
import {
  DEPT_PREFIX,
  REPORTS_PREFIX,
  orgMeta,
  deptOf,
  deptInfoByAgent,
  computeZones,
  computeEdges,
  zoneAt,
  arrangeByDept,
  arrangeOrgChart,
  orgLoopCount,
  managersOf,
  tidyByDept,
  newcomerOrigin,
  orgTagFits,
  resolveConnect,
  connectDraftGeometry,
  normalizeLineStyle,
  LINE_STYLES,
  paintTiers,
} from '@/utils/gridOrg'

/**
 * Org-overlay state machine for the Dashboard Grid view
 * (trinity-enterprise#305): department zones, reporting lines, connect-port
 * drag, drop-to-assign, zone block move, arrange/tidy, direction affordances.
 *
 * FleetGrid.vue owns the canvas (pan/zoom, tile drag, culling) and passes its
 * view refs in; this composable owns everything org. Tag writes go through
 * the network store (atomic PUT set-list; agent_tags_changed WS keeps other
 * browsers converged).
 */
export function useOrgOverlay({ agents, layout, canvasEl, vz, vtx, vty, draggingName, fitView }) {
  const gridStore = useFleetGridStore()
  const networkStore = useNetworkStore()

  // --- visibility toggles (persisted per user, server-side since ent#413) ---
  // The store owns the record (`grid_org`) beside the layout and tile prefs;
  // this composable only reads and toggles it.
  const showZones = computed(() => gridStore.orgPrefs.zones !== false)
  const showLines = computed(() => gridStore.orgPrefs.lines !== false)

  const lineStyle = computed(() => normalizeLineStyle(gridStore.orgPrefs.lineStyle))
  function setLineStyle(style) {
    if (LINE_STYLES.includes(style)) gridStore.setLineStyle(style)
  }

  // The board was arranged as an org chart (and not hand-arranged since by a
  // classic arrange / reset). Straight lines then use the gap router.
  const orgLayoutOn = computed(() => gridStore.orgPrefs.orgLayout === true)
  const keepArranged = computed(() => orgLayoutOn.value && gridStore.orgPrefs.keepArranged === true)

  function toggleZones() {
    gridStore.setOrgPref('zones', !showZones.value)
  }
  function toggleLines() {
    gridStore.setOrgPref('lines', !showLines.value)
  }

  // --- derived org state ---
  const meta = computed(() => orgMeta(agents.value))
  const deptByAgent = computed(() => deptInfoByAgent(agents.value, meta.value))
  const zones = computed(() =>
    showZones.value ? computeZones(layout.value, agents.value, meta.value) : []
  )

  // Committed edges + a stable world-space viewport. Deliberately does NOT
  // track the connect cursor (the SVG has overflow:visible, so the draft may
  // draw outside the box) — pointermove never re-runs computeEdges.
  const wireLayer = computed(() => {
    if (!showLines.value) return null
    const edges = computeEdges(layout.value, agents.value, lineStyle.value, {
      routed: orgLayoutOn.value,
    })
    if (edges.length === 0 && !connecting.value) return null
    const b = layoutBBox(layout.value)
    const M = 200
    return { x: b.x - M, y: b.y - M, w: b.w + 2 * M, h: b.h + 2 * M, edges }
  })

  // --- canvas-scoped toast (completed verbs get a toast + Undo; failures
  // render as a persistent alert with a named problem and fix) ---
  const orgToast = ref(null) // { message, type: 'success'|'error', undo?: fn }
  let _toastTimer = null

  function _toast(message, { undo = null, type = 'success' } = {}) {
    clearTimeout(_toastTimer)
    orgToast.value = { message, type, undo }
    if (type !== 'error') {
      _toastTimer = setTimeout(() => {
        orgToast.value = null
      }, 6000)
    }
  }
  function dismissToast() {
    clearTimeout(_toastTimer)
    orgToast.value = null
  }
  async function undoToast() {
    const t = orgToast.value
    dismissToast()
    if (t && t.undo) {
      try {
        await t.undo()
      } catch {
        _toast('Undo failed — the fleet may have changed. Refresh and check the agent’s tags.', { type: 'error' })
      }
    }
  }

  function _worldPoint(e) {
    const rect = canvasEl.value.getBoundingClientRect()
    return [
      (e.clientX - rect.left - vtx.value) / vz.value,
      (e.clientY - rect.top - vty.value) / vz.value,
    ]
  }

  // --- hover states ---
  const hoverAgent = ref(null)
  const hoverEdge = ref(null) // {id, mid, manager, report} for the line chip

  function onTileEnter(name) {
    if (!draggingName.value && !connecting.value && !zoneDrag.value) hoverAgent.value = name
  }
  function onTileLeave(name) {
    if (hoverAgent.value === name) hoverAgent.value = null
  }
  function onEdgeEnter(e) {
    hoverEdge.value = e
  }
  function onEdgeLeave(e) {
    if (!e || (hoverEdge.value && hoverEdge.value.id === e.id)) hoverEdge.value = null
  }
  function edgeClass(e) {
    if (hoverEdge.value && hoverEdge.value.id === e.id) return 'hot'
    if (!hoverAgent.value) return ''
    return e.manager === hoverAgent.value || e.report === hoverAgent.value ? 'hot' : 'dim'
  }
  // Paint order + per-tier opacity for the wire layer (see paintTiers).
  const wireTiers = computed(() =>
    wireLayer.value ? paintTiers(wireLayer.value.edges, edgeClass) : []
  )

  // --- gesture lifecycle: every window-level drag ends on pointerup OR rolls
  // back on pointercancel, the window losing focus, or Escape. ---
  // Only the pointer that started the gesture steers, ends or cancels it: a
  // second finger on the canvas must not move a block or end a draft.
  function _bindGesture({ pointerId, move, up, cancel }) {
    const mine = (fn) => (e) => {
      if (e.pointerId === pointerId) fn(e)
    }
    // A mouse move that reports no button held means the release happened where
    // the page never saw it (a native menu, outside the window): the gesture
    // is over, and it is cancelled, never committed.
    const onMove = mine((e) => {
      if (e.pointerType === 'mouse' && e.buttons === 0) cancel()
      else move(e)
    })
    const onUp = mine(up)
    const onPointerCancel = mine(cancel)
    const onBlur = () => cancel()
    const onKey = (ev) => {
      if (ev.key === 'Escape') cancel()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('blur', onBlur)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('keydown', onKey)
    }
  }

  // --- connect drag. Two ports, one write, arrows always report → manager:
  //   'add-report' (bottom port): source is the manager, the drop target
  //                 becomes its report;
  //   'reports-to' (top port): source is the report, the drop target becomes
  //                 its manager. ---
  const connecting = ref(null) // { source, mode, sx, sy, x, y }
  const connectTarget = ref(null)
  let _connectRaf = 0
  let _connectEv = null
  let _connectUnbind = null

  function _endConnectGesture() {
    if (_connectUnbind) _connectUnbind()
    _connectUnbind = null
    if (_connectRaf) {
      cancelAnimationFrame(_connectRaf)
      _connectRaf = 0
    }
  }

  /** Abandon the in-flight connect: no tag write, no draft line left behind. */
  function cancelConnect() {
    _endConnectGesture()
    connecting.value = null
    connectTarget.value = null
  }

  function startConnect(name, e, mode = 'add-report') {
    if (e.button > 0) return // only the primary button / a touch starts a drag
    const p = layout.value[name]
    if (!p || !canvasEl.value) return
    const [x, y] = cellXY(p.c, p.r)
    const [wx, wy] = _worldPoint(e)
    connecting.value = {
      source: name,
      mode,
      sx: x + CELL_W / 2,
      sy: mode === 'reports-to' ? y : y + CELL_H,
      x: wx,
      y: wy,
    }
    hoverAgent.value = null
    _endConnectGesture()
    _connectUnbind = _bindGesture({ pointerId: e.pointerId, move: onConnectMove, up: onConnectUp, cancel: cancelConnect })
  }

  function onConnectMove(e) {
    _connectEv = e
    if (!_connectRaf) _connectRaf = requestAnimationFrame(_processConnectMove)
  }

  function _processConnectMove() {
    _connectRaf = 0
    const e = _connectEv
    if (!connecting.value || !canvasEl.value || !e) return
    const [wx, wy] = _worldPoint(e)
    connecting.value = { ...connecting.value, x: wx, y: wy }
    const el = document.elementFromPoint(e.clientX, e.clientY)
    const tile = el && el.closest ? el.closest('.gv-tile') : null
    const name = tile ? tile.dataset.agent : null
    connectTarget.value = resolveConnect(connecting.value.mode, connecting.value.source, name)
      ? name
      : null
  }

  /** The tile under a pointer event's own coordinates, if it is a valid target. */
  function _targetAt(c, e) {
    if (!e || typeof e.clientX !== 'number') return connectTarget.value
    const el = document.elementFromPoint(e.clientX, e.clientY)
    const tile = el && el.closest ? el.closest('.gv-tile') : null
    const name = tile ? tile.dataset.agent : null
    return resolveConnect(c.mode, c.source, name) ? name : null
  }

  async function onConnectUp(e) {
    _endConnectGesture()
    const c = connecting.value
    // The drop target comes from where the button was released, not from the
    // last tile hovered a moment earlier.
    const target = c ? _targetAt(c, e) : null
    connecting.value = null
    connectTarget.value = null
    if (!c || !target) return
    await commitConnect(c.mode, c.source, target)
  }

  /** The one write both ports (and the keyboard path) end in. */
  async function commitConnect(mode, source, target) {
    const link = resolveConnect(mode, source, target)
    if (!link) return
    const { manager, report } = link
    if (!orgTagFits(REPORTS_PREFIX, manager)) {
      _toast(
        `Can’t link: "${REPORTS_PREFIX}${manager}" exceeds the 50-character tag limit. Rename the manager agent shorter, or manage this line from the agent’s tags.`,
        { type: 'error' }
      )
      return
    }
    try {
      const { previous, next } = await networkStore.addReportsTo(report, manager)
      if (previous === next) {
        _toast(`${report} already reports to ${manager}`)
        return
      }
      _toast(`${report} now reports to ${manager}`, {
        undo: () => networkStore.setAgentTags(report, previous),
      })
    } catch (e) {
      _toast(
        `Couldn’t save the reporting line (${e?.response?.status || 'network error'}). You need owner access to ${report} — retry after checking.`,
        { type: 'error' }
      )
    }
  }

  // --- keyboard connect: Enter/Space on a port arms it, Enter/Space on a tile
  // completes it, Escape cancels. Same write as the pointer drag. ---
  const keyConnect = ref(null) // { source, mode }

  function _onKeyConnectEsc(e) {
    if (e.key === 'Escape') cancelKeyConnect()
  }
  function armConnect(name, mode) {
    if (keyConnect.value && keyConnect.value.source === name && keyConnect.value.mode === mode) {
      cancelKeyConnect()
      return
    }
    keyConnect.value = { source: name, mode }
    window.addEventListener('keydown', _onKeyConnectEsc)
  }
  function cancelKeyConnect() {
    keyConnect.value = null
    window.removeEventListener('keydown', _onKeyConnectEsc)
  }
  /** Returns true when the key press was consumed as a connect pick. */
  async function pickConnect(target) {
    const k = keyConnect.value
    if (!k) return false
    if (!resolveConnect(k.mode, k.source, target)) return true // self / info tile: stay armed
    cancelKeyConnect()
    await commitConnect(k.mode, k.source, target)
    return true
  }
  const keyConnectHint = computed(() => {
    const k = keyConnect.value
    if (!k) return ''
    return k.mode === 'reports-to'
      ? `Choose who ${k.source} reports to: Tab to an agent tile and press Enter. Escape cancels.`
      : `Choose an agent that reports to ${k.source}: Tab to an agent tile and press Enter. Escape cancels.`
  })

  const connectDraft = computed(() => {
    const c = connecting.value
    if (!c) return null
    return connectDraftGeometry(c.mode, c.sx, c.sy, c.x, c.y, lineStyle.value)
  })

  /** Live pill text for the in-flight drag, e.g. "a will report to b". */
  const connectPill = computed(() => {
    const c = connecting.value
    const link = c && connectTarget.value ? resolveConnect(c.mode, c.source, connectTarget.value) : null
    return link ? `${link.report} will report to ${link.manager}` : ''
  })

  async function removeEdge(e) {
    try {
      const { previous } = await networkStore.removeReportsTo(e.report, e.manager)
      hoverEdge.value = null
      _toast(`Removed reporting line ${e.report} → ${e.manager}`, {
        undo: () => networkStore.setAgentTags(e.report, previous),
      })
    } catch (err) {
      _toast(
        `Couldn’t remove the line (${err?.response?.status || 'network error'}). You need owner access to ${e.report}.`,
        { type: 'error' }
      )
    }
  }

  // --- drop-to-assign (tile drag over a writable zone) ---
  const dropZone = ref(null)

  /** Called from the tile-drag pointermove with the dragged tile's center. */
  function trackDropZone(cx, cy, dragged) {
    if (!showZones.value || zones.value.length === 0) {
      dropZone.value = null
      return
    }
    const z = zoneAt(zones.value, cx, cy)
    if (!z || z.readOnly) {
      dropZone.value = null
      return
    }
    const a = agents.value.find((x) => x.name === dragged)
    dropZone.value = a && deptOf(a, meta.value) !== z.dept ? z.dept : null
  }

  /** Called from the tile-drag pointerup AFTER the tile move commits. */
  async function commitDrop(name, cx, cy) {
    const pending = dropZone.value
    dropZone.value = null
    if (!pending) return
    // Re-validate at drop against fresh zones (roster/tags may have changed
    // mid-drag) — never commit a stale highlight.
    const z = zoneAt(zones.value, cx, cy)
    if (!z || z.readOnly || z.dept !== pending) return
    const a = agents.value.find((x) => x.name === name)
    if (!a || deptOf(a, meta.value) === z.dept) return
    if (!orgTagFits(DEPT_PREFIX, z.dept)) return
    try {
      const { previous } = await networkStore.assignDept(name, z.dept)
      _toast(`${name} moved to ${z.dept}`, {
        undo: () => networkStore.setAgentTags(name, previous),
      })
    } catch (e) {
      _toast(
        `Couldn’t change department (${e?.response?.status || 'network error'}). You need owner access to ${name}.`,
        { type: 'error' }
      )
    }
  }

  // --- block move (drag a zone header to move the whole department) ---
  const zoneDrag = ref(null) // { dept, members, memberSet, dx, dy, dc, dr, valid }
  let zdStartX = 0
  let zdStartY = 0
  let _zoneRaf = 0
  let _zoneEv = null
  let _zoneUnbind = null

  function _endZoneGesture() {
    if (_zoneUnbind) _zoneUnbind()
    _zoneUnbind = null
    if (_zoneRaf) {
      cancelAnimationFrame(_zoneRaf)
      _zoneRaf = 0
    }
  }

  /** Abandon the block move: the tiles go back, nothing is written. */
  function cancelZoneDrag() {
    _endZoneGesture()
    zoneDrag.value = null
  }

  function zoneStyle(z) {
    const style = {
      '--zc': `var(--gv-dept-${z.slot})`,
      left: z.x + 'px',
      top: z.y + 'px',
      width: z.w + 'px',
      height: z.h + 'px',
    }
    const zd = zoneDrag.value
    if (zd && zd.dept === z.dept) {
      style.transform = `translate(${zd.dx}px,${zd.dy}px)`
    }
    return style
  }

  function startZoneDrag(z, e) {
    if (e.button > 0) return // only the primary button / a touch starts a drag
    if (draggingName.value || connecting.value || zoneDrag.value) return
    const members = agents.value
      .filter((a) => deptOf(a, meta.value) === z.dept && layout.value[a.name])
      .map((a) => a.name)
    if (members.length === 0) return
    zdStartX = e.clientX
    zdStartY = e.clientY
    zoneDrag.value = {
      dept: z.dept,
      members,
      memberSet: new Set(members),
      dx: 0,
      dy: 0,
      dc: 0,
      dr: 0,
      valid: true,
    }
    hoverAgent.value = null
    _endZoneGesture()
    _zoneUnbind = _bindGesture({ pointerId: e.pointerId, move: onZoneDragMove, up: onZoneDragUp, cancel: cancelZoneDrag })
  }

  function _zoneTargetsValid(zd, dc, dr) {
    if (dc === 0 && dr === 0) return true
    const occ = new Set()
    for (const [n, p] of Object.entries(layout.value)) {
      if (!zd.memberSet.has(n)) occ.add(`${p.c},${p.r}`)
    }
    for (const n of zd.members) {
      const p = layout.value[n]
      if (!p) return false
      const c = p.c + dc
      const r = p.r + dr
      if (Math.abs(c) > COORD_LIMIT || Math.abs(r) > COORD_LIMIT) return false
      if (occ.has(`${c},${r}`)) return false
    }
    return true
  }

  function onZoneDragMove(e) {
    _zoneEv = e
    if (!_zoneRaf) _zoneRaf = requestAnimationFrame(_processZoneMove)
  }

  function _processZoneMove() {
    _zoneRaf = 0
    const e = _zoneEv
    const zd = zoneDrag.value
    if (!zd || !e) return
    const dx = (e.clientX - zdStartX) / vz.value
    const dy = (e.clientY - zdStartY) / vz.value
    const dc = Math.round(dx / (CELL_W + GAP_X))
    const dr = Math.round(dy / (CELL_H + GAP_Y))
    zoneDrag.value = { ...zd, dx, dy, dc, dr, valid: _zoneTargetsValid(zd, dc, dr) }
  }

  function onZoneDragUp() {
    _endZoneGesture()
    const zd = zoneDrag.value
    zoneDrag.value = null
    if (!zd || (zd.dc === 0 && zd.dr === 0)) return
    // Re-validate at drop — the layout may have changed mid-drag (roster
    // sync, newcomer placement). A stale ok is never committed.
    if (_zoneTargetsValid(zd, zd.dc, zd.dr)) {
      moveBlockManual(zd.members, zd.dc, zd.dr)
    }
  }

  const zoneSockets = computed(() => {
    const zd = zoneDrag.value
    if (!zd || (zd.dc === 0 && zd.dr === 0)) return []
    return zd.members
      .filter((n) => layout.value[n])
      .map((n) => {
        const p = layout.value[n]
        const [x, y] = cellXY(p.c + zd.dc, p.r + zd.dr)
        return { key: n, x, y }
      })
  })

  // --- arrange / tidy ---
  function arrangeNow() {
    gridStore.applyLayout(arrangeByDept(agents.value, meta.value))
    if (fitView) requestAnimationFrame(() => fitView())
  }

  // --- Arrange: Org chart + Keep arranged ---
  const _orgSnapshot = () => ({
    layout: { ...layout.value },
    patch: {
      lineStyle: normalizeLineStyle(gridStore.orgPrefs.lineStyle),
      orgLayout: gridStore.orgPrefs.orgLayout === true,
      keepArranged: gridStore.orgPrefs.keepArranged === true,
    },
  })

  function arrangeOrgNow() {
    const before = _orgSnapshot()
    gridStore.commitBoard(arrangeOrgChart(agents.value, meta.value, layout.value), {
      lineStyle: 'straight',
      orgLayout: true,
    })
    const loops = orgLoopCount(agents.value)
    const loopNote = loops ? ` — ${loops} agent${loops === 1 ? '' : 's'} in a reporting loop` : ''
    // One Undo: layout, line style and Keep arranged state together.
    _toast(`Arranged as an org chart${loopNote}`, {
      undo: () => gridStore.commitBoard(before.layout, before.patch),
    })
    if (fitView) requestAnimationFrame(() => fitView())
  }

  function toggleKeepArranged() {
    if (!orgLayoutOn.value) return
    const before = _orgSnapshot()
    if (keepArranged.value) {
      gridStore.setOrgState({ keepArranged: false })
      _toast('Keep arranged is off', {
        undo: () => gridStore.commitBoard(before.layout, before.patch),
      })
      return
    }
    gridStore.commitBoard(arrangeOrgChart(agents.value, meta.value, layout.value), {
      keepArranged: true,
    })
    _toast('Keep arranged is on: the chart re-arranges when reporting lines change', {
      undo: () => gridStore.commitBoard(before.layout, before.patch),
    })
    if (fitView) requestAnimationFrame(() => fitView())
  }

  /** A hand move (drag or keyboard) while Keep arranged is on switches it off. */
  function moveTileManual(name, c, r) {
    if (!keepArranged.value) {
      gridStore.moveTile(name, c, r)
      return
    }
    const before = _orgSnapshot()
    gridStore.moveTile(name, c, r)
    gridStore.setOrgState({ keepArranged: false })
    _toast('Keep arranged turned off because you moved a tile', {
      undo: () => gridStore.commitBoard(before.layout, before.patch),
    })
  }

  /** A department block move while Keep arranged is on switches it off, like a tile move. */
  function moveBlockManual(members, dc, dr) {
    if (!keepArranged.value) {
      gridStore.moveTiles(members, dc, dr)
      return
    }
    const before = _orgSnapshot()
    gridStore.moveTiles(members, dc, dr)
    gridStore.setOrgState({ keepArranged: false })
    _toast('Keep arranged turned off because you moved a department', {
      undo: () => gridStore.commitBoard(before.layout, before.patch),
    })
  }

  // Re-arrange when the roster or any reports-to tag changes (connect gesture,
  // wire removal, new or deleted agent). Reads the UNFILTERED roster, so the
  // type-to-filter never moves a tile. An empty roster means "not loaded yet".
  const _orgSignature = computed(() =>
    agents.value
      .map((a) => `${a.name}:${managersOf(a).join(',')}`)
      .sort()
      .join('\n')
  )
  watch(_orgSignature, () => {
    if (!keepArranged.value || agents.value.length === 0) return
    const next = arrangeOrgChart(agents.value, meta.value, layout.value)
    const same =
      Object.keys(next).every(
        (k) => layout.value[k] && layout.value[k].c === next[k].c && layout.value[k].r === next[k].r
      ) && agents.value.every((a) => layout.value[a.name])
    if (!same) {
      gridStore.commitBoard(next)
      if (fitView) requestAnimationFrame(() => fitView())
    }
  })

  /** Zone-aware Tidy; returns false when zones are off/empty (caller falls
   *  back to the classic global tidy). */
  function tidyZones() {
    if (!showZones.value || zones.value.length === 0) return false
    gridStore.applyLayout(tidyByDept(layout.value, agents.value, meta.value))
    return true
  }

  /** originFor hook for syncLayout: newcomers join their department's hull. */
  function newcomerOriginFor(name, layoutSoFar) {
    return newcomerOrigin(name, layoutSoFar, agents.value, meta.value)
  }

  // --- New department (bootstrap affordance) ---
  const newDeptOpen = ref(false)
  const newDeptName = ref('')
  const newDeptError = ref('')
  const assignMode = ref(null) // { dept, count }

  function openNewDept() {
    newDeptOpen.value = true
    newDeptName.value = ''
    newDeptError.value = ''
  }
  function closeNewDept() {
    newDeptOpen.value = false
  }
  function confirmNewDept() {
    const name = newDeptName.value.trim().toLowerCase()
    if (!name || !/^[a-z0-9-]+$/.test(name)) {
      newDeptError.value =
        'Department names use lowercase letters, numbers, and hyphens — e.g. "marketing" or "gtm-emea".'
      return
    }
    if (!orgTagFits(DEPT_PREFIX, name)) {
      newDeptError.value = `Too long: "${DEPT_PREFIX}${name}" must be ≤ 50 characters.`
      return
    }
    newDeptOpen.value = false
    assignMode.value = { dept: name, count: 0 }
  }

  /** Tile click while assign mode is armed adds the agent to the new dept. */
  async function assignModeClick(name) {
    const m = assignMode.value
    if (!m) return false
    try {
      await networkStore.assignDept(name, m.dept)
      assignMode.value = { ...m, count: m.count + 1 }
    } catch (e) {
      _toast(
        `Couldn’t add ${name} to ${m.dept} (${e?.response?.status || 'network error'}).`,
        { type: 'error' }
      )
    }
    return true
  }

  function endAssignMode() {
    const m = assignMode.value
    assignMode.value = null
    if (m && m.count > 0) {
      _toast(`${m.dept}: ${m.count} agent${m.count === 1 ? '' : 's'} assigned`)
    }
  }

  /** Roster changed mid-gesture: drop every in-flight org drag. */
  function cancelOrgDrags() {
    if (connecting.value || _connectUnbind) cancelConnect()
    if (zoneDrag.value || _zoneUnbind) cancelZoneDrag()
    dropZone.value = null
    cancelKeyConnect()
  }

  function destroy() {
    cancelOrgDrags()
    clearTimeout(_toastTimer)
  }

  return {
    // toggles
    showZones,
    showLines,
    toggleZones,
    toggleLines,
    lineStyle,
    setLineStyle,
    // derived
    meta,
    deptByAgent,
    zones,
    wireLayer,
    wireTiers,
    connectDraft,
    connectPill,
    zoneSockets,
    // hover / drag state
    hoverAgent,
    hoverEdge,
    connecting,
    connectTarget,
    dropZone,
    zoneDrag,
    // handlers
    onTileEnter,
    onTileLeave,
    onEdgeEnter,
    onEdgeLeave,
    edgeClass,
    startConnect,
    armConnect,
    cancelKeyConnect,
    pickConnect,
    keyConnect,
    keyConnectHint,
    removeEdge,
    trackDropZone,
    commitDrop,
    startZoneDrag,
    zoneStyle,
    arrangeNow,
    arrangeOrgNow,
    orgLayoutOn,
    keepArranged,
    toggleKeepArranged,
    moveTileManual,
    tidyZones,
    newcomerOriginFor,
    // new department / assign mode
    newDeptOpen,
    newDeptName,
    newDeptError,
    assignMode,
    openNewDept,
    closeNewDept,
    confirmNewDept,
    assignModeClick,
    endAssignMode,
    // toast
    orgToast,
    dismissToast,
    undoToast,
    // lifecycle
    cancelOrgDrags,
    destroy,
  }
}
