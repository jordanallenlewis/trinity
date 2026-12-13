/**
 * Org-overlay helpers for the Dashboard Grid view (zones + reporting lines,
 * trinity-enterprise#305). Pure functions over the existing lattice layout;
 * no DOM, no Vue. The grid's coordinate model is untouched — zones are
 * DERIVED (hull model) from wherever the member tiles sit, never a
 * constraint.
 *
 * Data conventions (reads tolerant, writes namespaced):
 *   department      → `dept-<name>` tag on the agent
 *   reporting line  → `reports-to-<agent>` tag on the REPORT agent
 *                     (direction is encoded by which row carries the tag)
 *   bootstrap mode  → while NO agent in the fleet carries a `dept-*` tag,
 *                     an agent's first plain tag counts as its department so
 *                     existing tag-organized fleets see zones on day one.
 *                     Bootstrap zones are READ-ONLY (never drop-assigned) and
 *                     the fallback switches off fleet-wide the moment the
 *                     first explicit `dept-*` tag appears.
 * (Hyphen namespaces, not colons — the tags API allows [a-z0-9-] only.
 *  Server-side these prefixes are reserved against agent-principal writes;
 *  keep in sync with ORG_TAG_PREFIXES in src/backend/db/tags.py.)
 */

import { CELL_W, CELL_H, GAP_X, GAP_Y, COORD_LIMIT, cellXY, nearestFreeCell } from './gridLayout'
import { isWidgetKey } from './gridWidgets'

/**
 * Layout entries that are NOT agents — today, info tiles (ent#325).
 *
 * Both arrange helpers below rebuild a FRESH map keyed from the `agents`
 * array, and `fleetGrid.applyLayout` replaces the layout wholesale, so
 * without this every `widget:*` position was destroyed by a single "Tidy up"
 * or "Group by dept" the moment the org overlay was on. Seeding the output
 * with these keys first both preserves them and makes them obstacles the
 * agent placement flows around, since both helpers place through
 * `nearestFreeCell`.
 */
function nonAgentEntries(layout, agents) {
  const agentNames = new Set((agents || []).map((a) => a.name))
  const out = {}
  for (const [k, p] of Object.entries(layout || {})) {
    if (!agentNames.has(k) && isWidgetKey(k)) out[k] = { c: p.c, r: p.r }
  }
  return out
}

export const DEPT_PREFIX = 'dept-'
export const REPORTS_PREFIX = 'reports-to-'

/** Mirror of the tags router's cap (routers/tags.py) — client preflight only. */
export const TAG_MAX_LENGTH = 50

/**
 * Zone-frame chrome budget in px. The lattice gaps in gridLayout.js are sized
 * so this chrome fits INSIDE a regular gap — two departments can occupy
 * adjacent rows/columns with no spacer cells and no frame collision. The
 * contract (left+right ≤ GAP_X, top+bottom ≤ GAP_Y) is pinned by a unit test.
 */
export const ZONE_CHROME = { left: 22, right: 10, top: 34, bottom: 10 }

/** True for tags that carry org-overlay facts — generic tag UIs hide these. */
export function isOrgTag(tag) {
  return (
    typeof tag === 'string' &&
    (tag.startsWith(DEPT_PREFIX) || tag.startsWith(REPORTS_PREFIX))
  )
}

/** Client preflight for the router's 50-char tag cap. */
export function orgTagFits(prefix, value) {
  return (prefix + value).length <= TAG_MAX_LENGTH
}

/**
 * Fleet-wide org context. `bootstrap` = no explicit `dept-*` tag anywhere,
 * which is the only state where the plain-tag fallback applies.
 */
export function orgMeta(agents) {
  const bootstrap = !agents.some((a) =>
    (a.tags || []).some((t) => t.startsWith(DEPT_PREFIX) && t.length > DEPT_PREFIX.length)
  )
  return { bootstrap }
}

/** Department of an agent under the given org context, or null. */
export function deptOf(agent, meta) {
  const tags = agent.tags || []
  const namespaced = tags.find(
    (t) => t.startsWith(DEPT_PREFIX) && t.length > DEPT_PREFIX.length
  )
  if (namespaced) return namespaced.slice(DEPT_PREFIX.length)
  const m = meta || { bootstrap: true }
  if (!m.bootstrap) return null
  return tags.find((t) => !isOrgTag(t)) || null
}

/** Manager names this agent reports to (usually 0 or 1, multiple allowed). */
export function managersOf(agent) {
  return (agent.tags || [])
    .filter((t) => t.startsWith(REPORTS_PREFIX) && t.length > REPORTS_PREFIX.length)
    .map((t) => t.slice(REPORTS_PREFIX.length))
}

/** All departments present in a fleet under the given context, sorted. */
export function allDepts(agents, meta) {
  const m = meta || orgMeta(agents)
  return [...new Set(agents.map((a) => deptOf(a, m)).filter(Boolean))].sort()
}

/**
 * Stable palette slot for a department: hash of the NAME, not its position
 * in the current dept list — adding or removing a department never recolors
 * the others. 8 slots (`--gv-dept-0..7` CSS vars themed in FleetGrid.vue);
 * distinct departments may share a slot past 8 — accepted, and zone labels /
 * ribbons always carry the name so identity never rides on hue alone.
 */
export const DEPT_SLOT_COUNT = 8

export function deptSlot(dept) {
  let h = 5381
  for (let i = 0; i < dept.length; i++) {
    h = ((h << 5) + h + dept.charCodeAt(i)) >>> 0
  }
  return h % DEPT_SLOT_COUNT
}

/** name → { name: dept, slot } for ribbon rendering on tiles. */
export function deptInfoByAgent(agents, meta) {
  const m = meta || orgMeta(agents)
  const map = {}
  for (const a of agents) {
    const d = deptOf(a, m)
    if (d) map[a.name] = { name: d, slot: deptSlot(d) }
  }
  return map
}

/**
 * Derived zone hulls: one pixel rect per department, wrapping the bounding
 * box of its placed member tiles, padded by ZONE_CHROME (left pad clears the
 * half-out avatar; top pad is the header band). `readOnly` marks bootstrap
 * (fallback-derived) zones — they render but never accept drop-assign.
 */
export function computeZones(layout, agents, meta) {
  const m = meta || orgMeta(agents)
  const groups = new Map()
  for (const a of agents) {
    const d = deptOf(a, m)
    if (!d || !layout[a.name]) continue
    if (!groups.has(d)) groups.set(d, { members: [], running: 0 })
    const g = groups.get(d)
    g.members.push(a.name)
    if ((a.status || '').toLowerCase() === 'running') g.running++
  }
  const zones = []
  for (const [dept, g] of groups.entries()) {
    let minC = Infinity
    let maxC = -Infinity
    let minR = Infinity
    let maxR = -Infinity
    for (const n of g.members) {
      const p = layout[n]
      if (p.c < minC) minC = p.c
      if (p.c > maxC) maxC = p.c
      if (p.r < minR) minR = p.r
      if (p.r > maxR) maxR = p.r
    }
    const [x0, y0] = cellXY(minC, minR)
    const [x1, y1] = cellXY(maxC, maxR)
    zones.push({
      dept,
      slot: deptSlot(dept),
      x: x0 - ZONE_CHROME.left,
      y: y0 - ZONE_CHROME.top,
      w: x1 + CELL_W - x0 + ZONE_CHROME.left + ZONE_CHROME.right,
      h: y1 + CELL_H - y0 + ZONE_CHROME.top + ZONE_CHROME.bottom,
      count: g.members.length,
      running: g.running,
      readOnly: m.bootstrap,
      anchor: { c: minC, r: minR },
      extent: { maxC, maxR },
    })
  }
  return zones.sort((a, b) => a.dept.localeCompare(b.dept))
}

/**
 * Point-in-zone test for the drag-to-assign drop affordance. Overlapping
 * hulls (interleaved manual layouts) resolve to the SMALLEST hit — the most
 * specific zone under the cursor, and deterministic.
 */
export function zoneAt(zones, x, y) {
  let best = null
  for (const z of zones) {
    if (x < z.x || x > z.x + z.w || y < z.y || y > z.y + z.h) continue
    if (!best || z.w * z.h < best.w * best.h) best = z
  }
  return best
}

/** Line styles for reporting lines. `curved` is the original look. */
export const LINE_STYLES = ['curved', 'straight', 'direct']
export const DEFAULT_LINE_STYLE = 'curved'

/** Any stored/unknown value -> a valid style (older prefs have none). */
export function normalizeLineStyle(v) {
  return LINE_STYLES.includes(v) ? v : DEFAULT_LINE_STYLE
}

/**
 * Normalise a saved `grid_org` record. `zones` / `lines` default on; the
 * `lineStyle` key is only present when it is not the default, so a record
 * saved before the style existed (or with curved lines) is byte-identical to
 * what older builds wrote and read. `orgLayout` / `keepArranged` (the org chart
 * arrange) follow the same rule.
 */
export function normalizeOrgPrefs(v) {
  const o = v && typeof v === 'object' ? v : {}
  const out = { zones: o.zones !== false, lines: o.lines !== false }
  const style = normalizeLineStyle(o.lineStyle)
  if (style !== DEFAULT_LINE_STYLE) out.lineStyle = style
  // Like lineStyle, only written when on, so the record stays byte-identical
  // for anyone who never uses the org chart arrange. `keepArranged` needs
  // `orgLayout`: it has no meaning on a board that is not org-arranged.
  if (o.orgLayout === true) {
    out.orgLayout = true
    if (o.keepArranged === true) out.keepArranged = true
  }
  return out
}

const r2 = (n) => Math.round(n * 100) / 100

function curvePath(ax, ay, bx, by, vertical) {
  const k = Math.min(120, Math.max(28, (vertical ? Math.abs(by - ay) : Math.abs(bx - ax)) * 0.4))
  if (vertical) {
    const s = by > ay ? 1 : -1
    return `M ${ax} ${ay} C ${ax} ${ay + s * k}, ${bx} ${by - s * k}, ${bx} ${by}`
  }
  const s = bx > ax ? 1 : -1
  return `M ${ax} ${ay} C ${ax + s * k} ${ay}, ${bx - s * k} ${by}, ${bx} ${by}`
}

/** Arrowhead polygon at the endpoint, oriented along the arrival axis. */
export function arrowheadPath(bx, by, vertical, s) {
  if (vertical) {
    return `M ${bx} ${by} L ${bx - 4} ${by - s * 8} L ${bx + 4} ${by - s * 8} Z`
  }
  return `M ${bx} ${by} L ${bx - s * 8} ${by - 4} L ${bx - s * 8} ${by + 4} Z`
}

/** Arrowhead polygon with its tip at (bx, by), pointing along `deg` degrees. */
export function arrowheadAtAngle(bx, by, deg) {
  const t = (deg * Math.PI) / 180
  const ux = Math.cos(t)
  const uy = Math.sin(t)
  const px = bx - 8 * ux
  const py = by - 8 * uy
  return `M ${r2(bx)} ${r2(by)} L ${r2(px - 4 * uy)} ${r2(py + 4 * ux)} L ${r2(px + 4 * uy)} ${r2(py - 4 * ux)} Z`
}

/**
 * Path for one reporting line, drawn report (`from`) -> manager (`to`), with
 * the arrowhead tip on the manager end, oriented along the FINAL segment.
 *
 *   style    'curved' | 'straight' | 'direct' (unknown -> curved)
 *   from, to {x, y} anchor points; `to` may carry `vertical` (arrival axis)
 *            and `s` (travel direction +1/-1 along it); both default from the
 *            dominant axis of the pair.
 *   siblings anchors {x, y} of the OTHER reports of the same manager that
 *            leave the same side, so `straight` can share one trunk: the
 *            manager's drop and the bus sit at the same spot for all of them.
 *
 * Returns { d, hit, ah, mid, tip, angle }: `d` the drawn path, `hit` the path
 * the click/hover area follows (for `straight` it leaves out the shared trunk
 * so a click there cannot remove the wrong sibling), `ah` the arrowhead
 * polygon, `mid` where the hover chip sits, `angle` the final segment's
 * direction in degrees (0 = +x, 90 = +y).
 */
export function edgePath(style, from, to, siblings = []) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const vertical = to.vertical ?? Math.abs(dy) >= Math.abs(dx)
  const s = to.s ?? ((vertical ? dy : dx) >= 0 ? 1 : -1)
  if (style === 'direct') {
    const angle = r2((Math.atan2(dy, dx) * 180) / Math.PI)
    const d = `M ${from.x} ${from.y} L ${to.x} ${to.y}`
    return {
      d,
      hit: d,
      ah: arrowheadAtAngle(to.x, to.y, angle),
      mid: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 },
      tip: { x: to.x, y: to.y },
      angle,
    }
  }
  const ah = arrowheadPath(to.x, to.y, vertical, s)
  const angle = vertical ? (s > 0 ? 90 : -90) : s > 0 ? 0 : 180
  const tip = { x: to.x, y: to.y }
  if (style !== 'straight') {
    return {
      d: curvePath(from.x, from.y, to.x, to.y, vertical),
      hit: null,
      ah,
      mid: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 },
      tip,
      angle,
    }
  }
  // Orthogonal elbow in axis-neutral terms: u runs along the arrival axis,
  // v across it. The bus sits halfway between the manager's anchor and the
  // nearest report anchor of the group, so every sibling uses the same one.
  const U = (p) => (vertical ? p.y : p.x)
  const V = (p) => (vertical ? p.x : p.y)
  const pt = (u, v) => (vertical ? { x: v, y: u } : { x: u, y: v })
  const cmd = (u, v) => (vertical ? `${v} ${u}` : `${u} ${v}`)
  const group = [from, ...siblings]
  let near = from
  for (const g of group) if (Math.abs(U(to) - U(g)) < Math.abs(U(to) - U(near))) near = g
  const bus = r2((U(to) + U(near)) / 2)
  const hv = (u) => (vertical ? 'V' : 'H') + ` ${u}`
  const cross = (v) => (vertical ? 'H' : 'V') + ` ${v}`
  if (V(from) === V(to)) {
    // Same column (or row): no elbow needed, one straight run.
    const d = `M ${from.x} ${from.y} ${hv(U(to))}`
    return { d, hit: d, ah, mid: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }, tip, angle }
  }
  const own = `M ${from.x} ${from.y} ${hv(bus)} ${cross(V(to))}`
  return {
    d: `${own} ${hv(U(to))}`,
    hit: own,
    ah,
    mid: pt((U(from) + bus) / 2, V(from)),
    tip,
    angle,
  }
}

/** Point where the ray from rect centre (cx, cy) toward (tx, ty) leaves the cell. */
function rectExit(cx, cy, tx, ty) {
  const dx = tx - cx
  const dy = ty - cy
  if (dx === 0 && dy === 0) return { x: cx, y: cy }
  const k = Math.min(
    dx === 0 ? Infinity : CELL_W / 2 / Math.abs(dx),
    dy === 0 ? Infinity : CELL_H / 2 / Math.abs(dy)
  )
  return { x: r2(cx + dx * k), y: r2(cy + dy * k) }
}

/**
 * Reporting edges as world-space paths, report -> manager (arrowhead at the
 * manager — "reports to" reads along the arrow; the stored `reports-to-*`
 * tag still lives on the report). Anchors sit on the facing tile edges along
 * the dominant axis (`direct` leaves each tile where the centre-to-centre line
 * exits it). Edges whose endpoint isn't placed (dangling tag, filtered
 * roster) are skipped. `style` is one of LINE_STYLES (default curved).
 */
export function computeEdges(layout, agents, style = DEFAULT_LINE_STYLE, opts = null) {
  const st = normalizeLineStyle(style)
  // While the board is org-arranged, Straight uses the lattice-gap router so
  // no line crosses a tile. Curved and Direct stay the user's choice and may
  // cross tiles; outside org layout Straight keeps its shared-trunk elbow shape.
  if (st === 'straight' && opts && opts.routed) return routeOrgEdges(layout, agents)
  const placed = new Set(Object.keys(layout))
  const raw = []
  for (const a of agents) {
    for (const manager of managersOf(a)) {
      if (manager === a.name) continue
      if (!placed.has(a.name) || !placed.has(manager)) continue
      const mp = layout[manager]
      const rp = layout[a.name]
      const [mx0, my0] = cellXY(mp.c, mp.r)
      const [rx0, ry0] = cellXY(rp.c, rp.r)
      const mx = mx0 + CELL_W / 2
      const my = my0 + CELL_H / 2
      const rx = rx0 + CELL_W / 2
      const ry = ry0 + CELL_H / 2
      const vertical = Math.abs(ry - my) >= Math.abs(rx - mx)
      // The path runs report (a) -> manager (b); `s` is the travel direction,
      // so the head at b points into the manager.
      let from, to, s
      if (st === 'direct') {
        from = rectExit(rx, ry, mx, my)
        to = rectExit(mx, my, rx, ry)
        s = 1
      } else if (vertical) {
        s = my > ry ? 1 : -1
        from = { x: rx, y: ry + (s * CELL_H) / 2 }
        to = { x: mx, y: my - (s * CELL_H) / 2 }
      } else {
        s = mx > rx ? 1 : -1
        from = { x: rx + (s * CELL_W) / 2, y: ry }
        to = { x: mx - (s * CELL_W) / 2, y: my }
      }
      raw.push({ report: a.name, manager, from, to: { ...to, vertical, s } })
    }
  }
  // Reports of one manager leaving the same side share a trunk (straight).
  const groups = new Map()
  for (const e of raw) {
    const key = `${e.manager}|${e.to.vertical}|${e.to.s}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(e)
  }
  return raw.map((e) => {
    const sibs = (groups.get(`${e.manager}|${e.to.vertical}|${e.to.s}`) || [])
      .filter((o) => o !== e)
      .map((o) => o.from)
    const p = edgePath(st, e.from, e.to, sibs)
    return {
      id: `${e.report}→${e.manager}`,
      manager: e.manager,
      report: e.report,
      d: p.d,
      hit: p.hit || p.d,
      ah: p.ah,
      mid: p.mid,
      angle: p.angle,
    }
  })
}

/**
 * The two connect gestures. `add-report` is the bottom port (drag from a
 * manager down to a report); `reports-to` is the top port (drag from a report
 * up to its manager). Both write the same `reports-to-<manager>` tag on the
 * report; only which tile is the drag SOURCE differs.
 */
export const CONNECT_MODES = ['add-report', 'reports-to']

/**
 * Who is the report and who is the manager once a connect drag drops on
 * `target`? Returns null for anything that can't be a reporting line: no
 * target, a self-drop, an unknown mode, or an info tile on either end (an info
 * tile is not an org node). Shared by both ports so the rules cannot diverge.
 */
export function resolveConnect(mode, source, target) {
  if (!source || !target || source === target) return null
  if (isWidgetKey(source) || isWidgetKey(target)) return null
  if (mode === 'add-report') return { manager: source, report: target }
  if (mode === 'reports-to') return { manager: target, report: source }
  return null
}

/**
 * Draft line while a connect drag is in flight, drawn report -> manager like
 * a committed wire so both ports read the same way: the arrowhead always sits
 * at the MANAGER end. `(sx, sy)` is the source port, `(x, y)` the cursor.
 * `head` names the end that carries the arrowhead ('source' | 'cursor').
 * `style` is one of LINE_STYLES; the draft follows the selected one.
 */
export function connectDraftGeometry(mode, sx, sy, x, y, style = DEFAULT_LINE_STYLE) {
  const managerIsSource = mode === 'add-report'
  const from = managerIsSource ? { x, y } : { x: sx, y: sy } // report end
  const to = managerIsSource ? { x: sx, y: sy } : { x, y } // manager end
  const st = normalizeLineStyle(style)
  const head = managerIsSource ? 'source' : 'cursor'
  if (st === 'direct') {
    const p = edgePath('direct', from, to)
    return { d: p.d, ah: p.ah, head, angle: p.angle }
  }
  const s = to.y >= from.y ? 1 : -1
  if (st === 'straight') {
    const p = edgePath(st, from, { ...to, vertical: true, s })
    return { d: p.d, ah: p.ah, head, angle: p.angle }
  }
  const k = Math.min(120, Math.max(30, Math.abs(to.y - from.y) * 0.4))
  return {
    d: `M ${from.x} ${from.y} C ${from.x} ${from.y + s * k}, ${to.x} ${to.y - s * k}, ${to.x} ${to.y}`,
    ah: arrowheadPath(to.x, to.y, true, s),
    head,
    angle: s > 0 ? 90 : -90,
  }
}

/**
 * Edges bucketed for painting: dimmed first, then normal, then highlighted,
 * so a highlighted line is never painted over by a sibling that shares its
 * trunk or bus. Each tier is drawn as ONE translucent group, which keeps a
 * segment shared by several edges the same tone as an unshared one (per-path
 * opacity would stack and darken every shared trunk).
 * `classOf(edge)` returns 'hot', 'dim' or '' (the overlay's edgeClass).
 */
export function paintTiers(edges, classOf) {
  const tiers = { dim: [], base: [], hot: [] }
  for (const e of edges) {
    const cls = classOf(e)
    tiers[cls === 'hot' || cls === 'dim' ? cls : 'base'].push(e)
  }
  return ['dim', 'base', 'hot']
    .filter((cls) => tiers[cls].length > 0)
    .map((cls) => ({ cls, edges: tiers[cls] }))
}

function blockCols(n) {
  return n <= 2 ? n : n <= 6 ? 2 : 3
}

/**
 * One-shot "Group by department" arrange: department blocks on the same
 * lattice (largest first, unassigned agents last). No spacer cells — the
 * lattice gaps absorb each zone's frame chrome (ZONE_CHROME contract), so
 * blocks pack densely and the grid stays uniform. Output is a normal layout
 * map — fully hand-editable afterwards, exactly like Tidy.
 */
export function arrangeByDept(agents, meta, layout = null) {
  const m = meta || orgMeta(agents)
  const groups = new Map()
  for (const a of agents) {
    const d = deptOf(a, m) || ''
    if (!groups.has(d)) groups.set(d, [])
    groups.get(d).push(a.name)
  }
  for (const list of groups.values()) list.sort()
  const order = [...groups.entries()].sort((x, y) => {
    if (!x[0]) return 1
    if (!y[0]) return -1
    return y[1].length - x[1].length || x[0].localeCompare(y[0])
  })
  const MAX_COLS = 8
  // Seed with the info tiles so their positions survive the arrange and the
  // department blocks flow around them (ent#325 AC). With no widgets on the
  // board `nearestFreeCell` returns every requested cell unchanged, so the
  // department layout is byte-identical to the pre-ent#325 behaviour — pinned
  // by a test, because that equivalence is the whole reason this is safe.
  const out = nonAgentEntries(layout, agents)
  let blockC = 0
  let blockR = 0
  let bandRows = 0
  for (const [, names] of order) {
    const cols = blockCols(names.length)
    const rows = Math.ceil(names.length / cols)
    if (blockC > 0 && blockC + cols > MAX_COLS) {
      blockC = 0
      blockR += bandRows
      bandRows = 0
    }
    names.forEach((n, i) => {
      out[n] = nearestFreeCell(out, blockC + (i % cols), blockR + Math.floor(i / cols))
    })
    blockC += cols
    bandRows = Math.max(bandRows, rows)
  }
  return out
}

/**
 * Zone-aware Tidy: compact each department (and the unassigned group) into a
 * block anchored at its OWN current top-left — "clean up in place", unlike
 * arrangeByDept's canonical packing. Groups are laid down in reading order of
 * their anchors; a collision with an already-placed block resolves to the
 * nearest free cell, so the result is always collision-free and
 * deterministic for a given input.
 */
export function tidyByDept(layout, agents, meta) {
  const m = meta || orgMeta(agents)
  const groups = new Map()
  for (const a of agents) {
    if (!layout[a.name]) continue
    const d = deptOf(a, m) || ''
    if (!groups.has(d)) groups.set(d, [])
    groups.get(d).push(a.name)
  }
  const entries = [...groups.entries()].map(([dept, names]) => {
    let minC = Infinity
    let minR = Infinity
    for (const n of names) {
      const p = layout[n]
      if (p.c < minC) minC = p.c
      if (p.r < minR) minR = p.r
    }
    const ordered = [...names].sort(
      (x, y) => layout[x].r - layout[y].r || layout[x].c - layout[y].c
    )
    return { dept, names: ordered, minC, minR }
  })
  entries.sort((a, b) => a.minR - b.minR || a.minC - b.minC)
  // Seed with the info tiles (ent#325): preserved, and treated as obstacles
  // by the `nearestFreeCell` placement below.
  const out = nonAgentEntries(layout, agents)
  for (const g of entries) {
    const cols = blockCols(g.names.length)
    g.names.forEach((n, i) => {
      out[n] = nearestFreeCell(out, g.minC + (i % cols), g.minR + Math.floor(i / cols))
    })
  }
  return out
}

/**
 * Placement origin for a newcomer joining an existing department: the first
 * free cell scanning from just right of its zone's hull. Feeds
 * normalizeLayout's `originFor` hook; agents without a placed department
 * keep the default origin.
 */
export function newcomerOrigin(name, layout, agents, meta) {
  const m = meta || orgMeta(agents)
  const agent = agents.find((a) => a.name === name)
  if (!agent) return null
  const d = deptOf(agent, m)
  if (!d) return null
  const zones = computeZones(layout, agents, m)
  const zone = zones.find((z) => z.dept === d)
  if (!zone) return null
  return { c: zone.extent.maxC + 1, r: zone.anchor.r }
}

/* GAP re-export so the chrome-budget unit test pins the contract in one
   place: ZONE_CHROME must fit inside the lattice gaps. */
export { GAP_X, GAP_Y }

/* ------------------------------------------------------------------ *
 * Org chart arrange ("Arrange: Org chart").
 *
 * Pure and deterministic: the result depends only on the agent names, their
 * reports-to tags and the info-tile cells, never on current positions or on
 * input order, so arranging an arranged board changes nothing.
 * ------------------------------------------------------------------ */

/** Direct reports with no reports of their own wrap past this many. */
export const ORG_FANOUT_ROW = 6
/**
 * The chart is at most this many columns wide, so every cell stays inside the
 * column range the loader accepts (columns 0..COORD_LIMIT; a saved cell beyond
 * it is treated as invalid on reload and moved to the origin). That bounds
 * columns only. Rows are not wrapped: a tree that would pass the last column
 * starts a further band of rows below, with one empty row between bands. The
 * chart's height is the sum of the band heights (each band as tall as its
 * tallest tree; a tree's height counts its reporting chain, a team wrapped
 * under a chain, and leaf reports ORG_FANOUT_ROW to a row; inside a tree, when
 * a manager's reports flow onto further rows, one empty row separates the rows
 * they flow into), plus the empty rows between bands, plus the loner rows
 * (ORG_LONER_ROW to a row) under one empty row, which is there only when the
 * chart has a tree above them (a fleet with no reporting line at all starts
 * its loners at row 0). It must stay within rows 0..COORD_LIMIT, or a reload
 * moves the lowest tiles; a single level with enough direct reports or loners
 * already passes that.
 */
export const ORG_CHART_COLS = COORD_LIMIT + 1
/** Loners (no manager, no reports) fill rows of at most this many. */
export const ORG_LONER_ROW = 8

const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Valid managers of each agent: the `reports-to-*` tags in tag order, minus
 * self-reports and managers that are not agents. Keys: every agent name.
 */
function orgManagers(agents) {
  const names = new Set(agents.map((a) => a.name))
  const out = new Map()
  for (const a of agents) {
    const seen = new Set()
    const list = []
    for (const m of managersOf(a)) {
      if (m === a.name || !names.has(m) || seen.has(m)) continue
      seen.add(m)
      list.push(m)
    }
    out.set(a.name, list)
  }
  return out
}

/**
 * Agents that sit in a reporting loop (any strongly connected group of two or
 * more, second managers included). Used for the arrange toast.
 */
export function orgLoopCount(agents) {
  const mgrs = orgManagers(agents)
  const names = [...mgrs.keys()].sort(byName)
  const index = new Map()
  const low = new Map()
  const onStack = new Set()
  const stack = []
  let counter = 0
  let total = 0
  // Iterative Tarjan: fleets are small, but a long chain must not blow the stack.
  for (const root of names) {
    if (index.has(root)) continue
    const work = [{ v: root, i: 0 }]
    index.set(root, counter)
    low.set(root, counter++)
    stack.push(root)
    onStack.add(root)
    while (work.length) {
      const f = work[work.length - 1]
      const outs = mgrs.get(f.v)
      if (f.i < outs.length) {
        const w = outs[f.i++]
        if (!index.has(w)) {
          index.set(w, counter)
          low.set(w, counter++)
          stack.push(w)
          onStack.add(w)
          work.push({ v: w, i: 0 })
        } else if (onStack.has(w)) {
          low.set(f.v, Math.min(low.get(f.v), index.get(w)))
        }
      } else {
        work.pop()
        if (work.length) {
          const p = work[work.length - 1].v
          low.set(p, Math.min(low.get(p), low.get(f.v)))
        }
        if (low.get(f.v) === index.get(f.v)) {
          let size = 0
          let w
          do {
            w = stack.pop()
            onStack.delete(w)
            size++
          } while (w !== f.v)
          if (size > 1) total += size
        }
      }
    }
  }
  return total
}

/** Placement tree: primary parent per agent, cycles broken deterministically. */
function orgTree(agents) {
  const mgrs = orgManagers(agents)
  const names = [...mgrs.keys()].sort(byName)
  const parent = new Map(names.map((n) => [n, mgrs.get(n)[0] || null]))
  const reportCount = new Map(names.map((n) => [n, 0]))
  for (const n of names) {
    const p = parent.get(n)
    if (p) reportCount.set(p, reportCount.get(p) + 1)
  }
  // Every node has at most one parent, so each cycle is found by a plain walk.
  const state = new Map()
  for (const start of names) {
    if (state.has(start)) continue
    const path = []
    let cur = start
    while (cur && !state.has(cur)) {
      state.set(cur, 1)
      path.push(cur)
      cur = parent.get(cur)
    }
    if (cur && state.get(cur) === 1) {
      const cycle = path.slice(path.indexOf(cur))
      cycle.sort((a, b) => reportCount.get(b) - reportCount.get(a) || byName(a, b))
      parent.set(cycle[0], null)
    }
    for (const n of path) state.set(n, 2)
  }
  const children = new Map(names.map((n) => [n, []]))
  for (const n of names) if (parent.get(n)) children.get(parent.get(n)).push(n)
  for (const list of children.values()) list.sort(byName)
  return { names, parent, children, mgrs }
}

/**
 * Relative block for the subtree under `name` (the manager sits at row 0).
 * `maxW` is the widest a block may be (in columns): a manager's reports that
 * would not fit side by side flow onto further rows under it.
 */
function treeBlock(name, children, maxW) {
  const kids = children.get(name)
  if (!kids.length) return { w: 1, h: 1, cells: [[name, 0, 0]], rootC: 0, size: 1 }
  const leaves = kids.filter((k) => !children.get(k).length)
  const parts = []
  if (leaves.length > ORG_FANOUT_ROW) {
    for (const k of kids) if (children.get(k).length) parts.push(treeBlock(k, children, maxW))
    const cells = leaves.map((n, i) => [n, i % ORG_FANOUT_ROW, Math.floor(i / ORG_FANOUT_ROW)])
    parts.push({
      w: ORG_FANOUT_ROW,
      h: Math.ceil(leaves.length / ORG_FANOUT_ROW),
      cells,
      lo: 0,
      hi: ORG_FANOUT_ROW - 1,
      size: leaves.length,
      wrapped: true,
    })
  } else {
    for (const k of kids) parts.push(treeBlock(k, children, maxW))
  }
  let off = 0
  let lo = Infinity
  let hi = -Infinity
  let bandTop = 0
  let bandH = 0
  let w = 0
  let size = 1
  const cells = []
  for (const p of parts) {
    // Reports that do not fit beside the previous ones start a new row band.
    if (off > 0 && off + p.w > maxW) {
      bandTop += bandH
      bandH = 0
      off = 0
    }
    // A subtree's own root column; a wrapped leaf block spans all its columns.
    const pLo = p.wrapped ? p.lo : p.rootC
    const pHi = p.wrapped ? p.hi : p.rootC
    lo = Math.min(lo, off + pLo)
    hi = Math.max(hi, off + pHi)
    for (const [n, c, r] of p.cells) cells.push([n, c + off, r + 1 + bandTop])
    off += p.w
    w = Math.max(w, off)
    bandH = Math.max(bandH, p.h + 1)
    size += p.size
  }
  const h = bandTop + bandH
  const rootC = Math.floor((lo + hi) / 2)
  cells.push([name, rootC, 0])
  // The leaf-block slot (when wrapped) has its own `rootC` unused; subtrees
  // carry theirs. Width is the sum of the parts.
  return { w: Math.max(w, 1), h, cells, rootC, size }
}

/**
 * "Arrange: Org chart". A report sits one row below its (first) manager, the
 * manager is centred over its reports, trees stand side by side, agents with
 * no reporting line fill a block under the trees. Info tiles keep their cells
 * and the chart moves as one rigid block to the first origin it fits.
 * Returns a layout map like `arrangeByDept`. A report with two managers sits
 * under the first (the second line is only drawn); a reporting loop is broken
 * at its busiest member; a missing manager makes the report a root; more than
 * ORG_FANOUT_ROW leaf reports wrap into rows.
 */
export function arrangeOrgChart(agents, meta, layout = null) {
  const { names, parent, children, mgrs } = orgTree(agents)
  const hasReports = new Set()
  for (const n of names) for (const m of mgrs.get(n)) hasReports.add(m)
  const roots = []
  const loners = []
  // A missing manager still marks the agent as part of the org (a root).
  const tagged = new Set(
    agents.filter((a) => managersOf(a).some((m) => m !== a.name)).map((a) => a.name)
  )
  for (const n of names) {
    if (parent.get(n)) continue
    if (tagged.has(n) || hasReports.has(n)) roots.push(n)
    else loners.push(n)
  }
  const blocks = roots.map((n) => ({ n, b: treeBlock(n, children, ORG_CHART_COLS) }))
  blocks.sort((x, y) => y.b.size - x.b.size || byName(x.n, y.n))
  const chart = []
  let off = 0
  let rows = 0
  let bandTop = 0
  blocks.forEach(({ b }) => {
    // Whole trees, never split: one that does not fit beside the previous
    // trees starts a new band of rows below (one empty row between bands).
    if (off > 0 && off + 1 + b.w > ORG_CHART_COLS) {
      bandTop = rows + 1
      off = 0
    } else if (off > 0) {
      off += 1
    }
    for (const [n, c, r] of b.cells) chart.push([n, c + off, r + bandTop])
    off += b.w
    rows = Math.max(rows, bandTop + b.h)
  })
  const lonerRow = blocks.length ? rows + 1 : 0
  loners.sort(byName).forEach((n, i) => {
    chart.push([n, i % ORG_LONER_ROW, lonerRow + Math.floor(i / ORG_LONER_ROW)])
  })

  const out = nonAgentEntries(layout, agents)
  const taken = new Set(Object.values(out).map((p) => `${p.c},${p.r}`))
  let oc = 0
  let or_ = 0
  if (taken.size) {
    const ws = Object.values(out)
    const maxC = Math.max(0, ...ws.map((p) => p.c))
    const maxR = Math.max(0, ...ws.map((p) => p.r))
    search: for (let r = 0; r <= maxR + 1; r++) {
      for (let c = 0; c <= maxC + 1; c++) {
        if (
          chart.every(
            ([, cc, rr]) =>
              !taken.has(`${cc + c},${rr + r}`) && cc + c <= COORD_LIMIT && rr + r <= COORD_LIMIT
          )
        ) {
          oc = c
          or_ = r
          break search
        }
      }
    }
  }
  for (const [n, c, r] of chart) out[n] = { c: c + oc, r: r + or_ }
  return out
}

/* ------------------------------------------------------------------ *
 * Org-layout line router (Straight while the board is org-arranged).
 *
 * Every segment lies in a lattice gap: horizontal runs inside a row gap
 * (GAP_Y tall), vertical runs inside a column gap (GAP_X wide); the only
 * pieces that touch a tile are the two vertical stubs, which end on the
 * report's top centre and the manager's bottom centre. So no segment can
 * cross a tile rect, agent or info tile, whatever the layout.
 *
 *   report one row under its manager -> one bus in the row gap between them,
 *     shared by all siblings of that manager;
 *   anything else (second managers, loops, wrapped fan-out rows) -> up into
 *     the gap above the report, sideways, a trunk up or down a neighbouring
 *     column gap, then into the gap below the manager.
 * Runs that share a channel get separate lanes (small offsets inside the free
 * band of the gap, clear of TILE_KEEP_OUT) unless they belong to the same bus.
 * ------------------------------------------------------------------ */

/**
 * Real rendered footprint of a tile beyond its cell, in px (numbers from
 * AgentTile.vue and FleetGrid.vue): the avatar (48px + 2px borders) is centred
 * on the left edge and hangs 26px out; the top port sits 4px above the tile
 * with a 3px ring; the bottom port 7px below with the same ring. Each side
 * carries 2px of clearance. Lines keep out of this rect on every tile except
 * where a stub meets its own tile's top or bottom centre.
 */
export const TILE_KEEP_OUT = { left: 28, right: 2, top: 9, bottom: 12 }

const CELL_PX_W = CELL_W + GAP_X
const CELL_PX_H = CELL_H + GAP_Y
const centreX = (c) => c * CELL_PX_W + CELL_W / 2
const rowTop = (r) => r * CELL_PX_H
const rowBottom = (r) => r * CELL_PX_H + CELL_H

/** Lane spacing: runs closer than this along a channel share a lane only if one bus. */
const LANE_MARGIN = 8

export function routeOrgEdges(layout, agents) {
  const edges = []
  const seen = new Set()
  for (const a of agents) {
    const rp = layout[a.name]
    if (!rp) continue
    for (const manager of managersOf(a)) {
      const mp = layout[manager]
      if (manager === a.name || !mp) continue
      const id = `${a.name}→${manager}`
      if (seen.has(id)) continue
      seen.add(id)
      edges.push({ id, report: a.name, manager, rp, mp })
    }
  }
  const lanes = new Map() // `${chan}|${key}` -> lane
  const lane = (kind, idx, key, lo, hi) => {
    const k = `${kind}${idx}|${key}`
    let l = lanes.get(k)
    if (!l) {
      l = { kind, idx, key, lo, hi, slot: 0, n: 1, id: k }
      lanes.set(k, l)
    } else {
      l.lo = Math.min(l.lo, lo)
      l.hi = Math.max(l.hi, hi)
    }
    return l
  }
  for (const e of edges) {
    const rx = centreX(e.rp.c)
    const mx = centreX(e.mp.c)
    e.rx = rx
    e.mx = mx
    const gA = e.rp.r - 1
    const gB = e.mp.r
    if (gA === gB) {
      e.kind = 'bus'
      if (rx !== mx) e.bus = lane('h', gB, `bus:${e.manager}`, Math.min(rx, mx), Math.max(rx, mx))
    } else {
      e.kind = 'trunk'
      const k = e.mp.c > e.rp.c ? e.rp.c : e.rp.c - 1
      const xT = k * CELL_PX_W + CELL_W + GAP_X / 2
      e.k = k
      const yAc = rowBottom(gA) + GAP_Y / 2
      const yBc = rowBottom(gB) + GAP_Y / 2
      e.a = lane('h', gA, `a:${e.id}`, Math.min(rx, xT), Math.max(rx, xT))
      e.v = lane('v', k, `v:${e.id}`, Math.min(yAc, yBc), Math.max(yAc, yBc))
      e.b = lane('h', gB, `bus:${e.manager}`, Math.min(xT, mx), Math.max(xT, mx))
    }
  }
  // Greedy lane assignment per channel, in a fixed order.
  const chans = new Map()
  for (const l of lanes.values()) {
    const c = `${l.kind}${l.idx}`
    if (!chans.has(c)) chans.set(c, [])
    chans.get(c).push(l)
  }
  for (const list of chans.values()) {
    list.sort((x, y) => x.lo - y.lo || x.hi - y.hi || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
    const ends = []
    for (const l of list) {
      let i = ends.findIndex((hi) => l.lo > hi + LANE_MARGIN)
      if (i < 0) i = ends.length
      ends[i] = l.hi
      l.slot = i
    }
    for (const l of list) l.n = ends.length
  }
  // Lanes live in the part of the gap that no tile part hangs into. The band is
  // fixed by TILE_KEEP_OUT; when a channel carries more lanes than the band
  // holds at a comfortable pitch, the lanes pack closer together rather than
  // step out of the band (they never enter a keep-out rect).
  const pos = (l) => {
    const f = (l.slot + 1) / (l.n + 1)
    if (l.kind === 'h') {
      const lo = rowBottom(l.idx) + TILE_KEEP_OUT.bottom
      const hi = rowBottom(l.idx) + GAP_Y - TILE_KEEP_OUT.top
      return r2(lo + (hi - lo) * f)
    }
    const lo = l.idx * CELL_PX_W + CELL_W + TILE_KEEP_OUT.right
    const hi = l.idx * CELL_PX_W + CELL_W + GAP_X - TILE_KEEP_OUT.left
    return r2(lo + (hi - lo) * f)
  }
  return edges.map((e) => {
    const top = rowTop(e.rp.r)
    const bot = rowBottom(e.mp.r)
    let pts
    if (e.kind === 'bus') {
      pts = e.bus
        ? [[e.rx, top], [e.rx, pos(e.bus)], [e.mx, pos(e.bus)], [e.mx, bot]]
        : [[e.rx, top], [e.mx, bot]]
    } else {
      const xT = pos(e.v)
      pts = [
        [e.rx, top], [e.rx, pos(e.a)], [xT, pos(e.a)],
        [xT, pos(e.b)], [e.mx, pos(e.b)], [e.mx, bot],
      ]
    }
    // Drop repeated points so every segment has length.
    pts = pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1])
    const cmd = (list) => list.map((p, i) => `${i ? 'L' : 'M'} ${p[0]} ${p[1]}`).join(' ')
    const own = pts.length > 2 ? pts.slice(0, -1) : pts
    const d = cmd(pts)
    return {
      id: e.id,
      manager: e.manager,
      report: e.report,
      d,
      hit: cmd(own),
      ah: arrowheadPath(e.mx, bot, true, -1),
      mid: { x: e.rx, y: r2((top + pts[1][1]) / 2) },
      angle: -90,
      routed: true,
      points: pts.map(([x, y]) => ({ x, y })),
    }
  })
}

/** Distance from a point to a routed line's press area (its path without the arrowhead segment). */
export function edgeDistance(edge, p) {
  const pts = edge.points
  if (!pts || pts.length < 2) return Infinity
  const own = pts.length > 2 ? pts.slice(0, -1) : pts
  let best = Infinity
  for (let i = 0; i + 1 < own.length; i++) {
    const a = own[i]
    const b = own[i + 1]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len2 = dx * dx + dy * dy
    const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0
    best = Math.min(best, Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)))
  }
  return best
}

/**
 * The routed line to act on for a press at `p` (path coordinates): of the lines
 * whose press area reaches `p` (within `reach`), the one whose drawn path is
 * nearest. Packed lanes sit closer together than the press stroke is wide, so
 * the browser's topmost hit is not always the line under the pointer. An exact
 * tie goes to the line drawn later, as the browser would. Null when no routed
 * line is in reach.
 */
export function nearestEdgeAt(edges, p, reach) {
  let best = null
  let bestD = Infinity
  for (const e of edges) {
    const d = edgeDistance(e, p)
    if (d <= reach && d <= bestD) {
      best = e
      bestD = d
    }
  }
  return best
}

/**
 * The Grid on first load, before anyone has arranged it (trinity-enterprise#1416).
 *
 * A pure function of the roster, recomputed on every reconcile until the person
 * makes a gesture (drag, tidy, group) — from then on their saved layout wins
 * and newcomers are placed beside it as before. Shape:
 *
 *   row -1   info tiles, left to right in one row (directly above the agents —
 *            no empty band between them, which is what left a large gap before);
 *            with `tileCols`, rows of that many ending at row -1
 *   row  0+  the person's agents in department blocks, packed left to right:
 *              1. the block holding the core agents (`core`, in that order —
 *                 the Chief of Staff, then the Company Brain), which share one
 *                 named group and stand in one column, the Brain below;
 *              2. other named departments, largest first;
 *              3. agents in no department (e.g. one built in the first session)
 *                 — so a new agent lands next to the core pair, never on top of
 *                 it and never off screen;
 *            then one empty column, then the system agent(s): set apart.
 *
 * A core agent whose department tag has not arrived yet is still placed in the
 * first block, so the pair does not jump when the tags land a poll later.
 * Blocks wrap onto a new band past MAX_COLS like `arrangeByDept`.
 */
/**
 * The lead of a department on first load (trinity-enterprise#1446): the one
 * member that other members report to and that reports to no member itself.
 * None when no member, or more than one, is that.
 */
function groupLead(names, agents) {
  if (names.length < 2) return null
  const inGroup = new Set(names)
  const byName = new Map(agents.map((a) => [a.name, a]))
  const reports = new Map()
  const managed = new Set()
  for (const n of names) {
    for (const m of managersOf(byName.get(n) || {})) {
      if (!inGroup.has(m) || m === n) continue
      reports.set(m, (reports.get(m) || 0) + 1)
      managed.add(n)
    }
  }
  const tops = [...reports.keys()].filter((m) => !managed.has(m))
  return tops.length === 1 ? tops[0] : null
}

export function firstLoadLayout(agents, widgetKeys = [], meta = null, core = [], { tileCols = null } = {}) {
  const m = meta || orgMeta(agents)
  const coreNames = (core || []).filter((n) => agents.some((a) => a.name === n && !a.is_system))
  const CORE_GROUP = '\u0000core'
  let coreDept = null
  for (const n of coreNames) {
    const d = deptOf(agents.find((a) => a.name === n), m)
    if (d) { coreDept = d; break }
  }
  const groups = new Map()
  for (const a of agents) {
    if (a.is_system) continue
    let g = deptOf(a, m) || ''
    if (coreNames.includes(a.name) && (!g || g === coreDept)) g = CORE_GROUP
    else if (coreDept && g === coreDept) g = CORE_GROUP
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g).push(a.name)
  }
  const rank = (n) => {
    const i = coreNames.indexOf(n)
    return i === -1 ? coreNames.length : i
  }
  for (const list of groups.values()) list.sort((x, y) => rank(x) - rank(y) || x.localeCompare(y))
  const order = [...groups.entries()].sort((x, y) => {
    if (x[0] === CORE_GROUP) return -1
    if (y[0] === CORE_GROUP) return 1
    if (!x[0]) return 1
    if (!y[0]) return -1
    return y[1].length - x[1].length || x[0].localeCompare(y[0])
  })

  const MAX_COLS = 8
  const out = {}
  let blockC = 0
  let blockR = 0
  let bandRows = 0
  for (const [g, names] of order) {
    // The core block is a column: the Chief of Staff on top, the Brain directly
    // below, so the reporting line is one short straight arrow down the gap
    // (#2066 lines leave a bottom and enter a top; side by side drew a loop).
    // Others in the core department fill further columns of the same height.
    const coreRows = g === CORE_GROUP ? Math.max(1, coreNames.length) : 0
    // trinity-enterprise#1446: a department with a lead (a built system
    // template: everyone else reports to it) puts the lead alone on the top
    // row and its reports below, so every line runs down, as on an org chart.
    // Its reports go three to a row from five up, so the block is wide rather
    // than tall and the board still reads with the assistant open. A lead that
    // reports to the Chief of Staff starts one row down, level with the Brain,
    // so that line runs down too.
    const lead = coreRows ? null : groupLead(names, agents)
    const rest = lead ? names.filter((n) => n !== lead) : names
    const drop = lead && coreNames.length && managersOf(agents.find((a) => a.name === lead) || {})
      .some((m) => coreNames.includes(m)) ? 1 : 0
    const cols = coreRows ? Math.ceil(names.length / coreRows)
      : lead && rest.length >= 5 ? 3 : Math.max(1, blockCols(rest.length))
    const rows = coreRows
      ? Math.min(coreRows, names.length)
      : (lead ? 1 + drop : 0) + Math.ceil(rest.length / cols)
    if (blockC > 0 && blockC + cols > MAX_COLS) {
      blockC = 0
      blockR += bandRows
      bandRows = 0
    }
    if (lead) out[lead] = { c: blockC, r: blockR + drop }
    const top = blockR + (lead ? 1 + drop : 0)
    ;(coreRows ? names : rest).forEach((n, i) => {
      out[n] = coreRows
        ? { c: blockC + Math.floor(i / coreRows), r: blockR + (i % coreRows) }
        : { c: blockC + (i % cols), r: top + Math.floor(i / cols) }
    })
    blockC += cols
    bandRows = Math.max(bandRows, rows)
  }

  const system = agents.filter((a) => a.is_system).map((a) => a.name).sort()
  if (system.length) {
    let c = blockC > 0 ? blockC + 1 : 0
    let r = blockR
    if (c + system.length > MAX_COLS && blockC > 0) {
      c = 0
      r = blockR + Math.max(bandRows, 1)
    }
    system.forEach((n, i) => { out[n] = { c: c + i, r } })
  }

  // One row of info tiles by default; `tileCols` (a narrow canvas, see
  // `firstLoadBoard`) wraps them into rows of that many, the last row
  // directly above the agents.
  const keys = widgetKeys || []
  const perRow = tileCols && tileCols > 0 ? tileCols : Math.max(1, keys.length)
  const tileRows = Math.ceil(keys.length / perRow)
  keys.forEach((k, i) => { out[k] = { c: i % perRow, r: Math.floor(i / perRow) - tileRows } })
  return out
}

/**
 * What the first view must keep clear of (trinity-enterprise#1416): FleetGrid's
 * own canvas overlays, as rectangles in canvas pixels. FleetGrid measures the
 * real ones (`getBoundingClientRect`); these defaults are their CSS positions
 * with the sizes measured in a real run of the page, used where nothing can be
 * measured (before the first paint, or under jsdom). They are corners, not
 * bands: the org toolbar and the Tiles button top-right, the zoom controls and
 * their readout bottom-left, the legend bottom-right (clear of the help button).
 */
export function firstViewObstacles(vw, vh) {
  return [
    { x: vw - 16 - 270, y: 14, w: 270, h: 36 },   // .gv-orgctl
    { x: vw - 16 - 60, y: 58, w: 60, h: 30 },     // .gv-tilesctl
    { x: 14, y: vh - 14 - 86, w: 30, h: 86 },     // .gv-zoomctl
    { x: 50, y: vh - 18 - 20, w: 32, h: 20 },     // .gv-zoomlvl
    { x: vw - 84 - 320, y: vh - 14 - 30, w: 320, h: 30 },   // .gv-legend
  ]
}

/** The zoom a new person can read the cards at (trinity-enterprise#1416). */
export const FIRST_VIEW_MIN_ZOOM = 0.7

/**
 * The view for the automatic first-load board (trinity-enterprise#1416).
 *
 * Frames the WHOLE board (every info tile, the core group, the other agents and
 * the system agent) inside the canvas, at the largest zoom (up to `zMax`) at
 * which no card sits under one of FleetGrid's overlays (`obstacles`), placed as
 * near the top-left as that allows (never centred: a centred fit left an empty
 * band above the board). Each card counts its avatar (`overhang`, hanging off
 * its left edge) and the Headquarters group's frame around it.
 * Returns `{ z, tx, ty }` for the world transform.
 */
export function firstLoadFit(layout, vw, vh, {
  obstacles = firstViewObstacles(vw, vh), margin = 14, clearance = 6,
  overhang = 28, zMax = 1.1, zMin = 0.15, step = 0.005, zones = [],
} = {}) {
  const cells = Object.values(layout || {})
  if (!cells.length) cells.push({ c: 0, r: 0 })
  const boxes = cells.map((p) => {
    const [x, y] = cellXY(p.c, p.r)
    return { x0: x - overhang, y0: y, x1: x + CELL_W + ZONE_CHROME.right, y1: y + CELL_H + ZONE_CHROME.bottom }
  })
  // trinity-enterprise#1446: a department's frame, its header band above the
  // top row of cards included, is framed with the cards, so the header is
  // never left above the canvas, under the toolbar.
  for (const z of zones || []) boxes.push({ x0: z.x, y0: z.y, x1: z.x + z.w, y1: z.y + z.h })
  const bx = Math.min(...boxes.map((b) => b.x0))
  const by = Math.min(...boxes.map((b) => b.y0))
  const keepOut = (obstacles || []).filter((o) => o && o.w > 0 && o.h > 0)
    .map((o) => ({ x0: o.x - clearance, y0: o.y - clearance, x1: o.x + o.w + clearance, y1: o.y + o.h + clearance }))
  // Where the board's top-left corner may go: the margin, or just past an overlay.
  const lefts = [...new Set([margin, ...keepOut.map((o) => o.x1)])].filter((v) => v >= margin && v < vw).sort((a, b) => a - b)
  const tops = [...new Set([margin, ...keepOut.map((o) => o.y1)])].filter((v) => v >= margin && v < vh).sort((a, b) => a - b)
  const fits = (z, left, top) => boxes.every((b) => {
    const r = { x0: left + (b.x0 - bx) * z, y0: top + (b.y0 - by) * z, x1: left + (b.x1 - bx) * z, y1: top + (b.y1 - by) * z }
    if (r.x1 > vw - margin || r.y1 > vh - margin) return false
    return keepOut.every((o) => r.x1 <= o.x0 || r.x0 >= o.x1 || r.y1 <= o.y0 || r.y0 >= o.y1)
  })
  for (let z = zMax; z >= zMin - 1e-9; z = Math.round((z - step) * 1000) / 1000) {
    for (const top of tops) {
      for (const left of lefts) {
        if (fits(z, left, top)) return { z, tx: left - bx * z, ty: top - by * z }
      }
    }
  }
  return { z: zMin, tx: margin - bx * zMin, ty: margin - by * zMin }
}

/**
 * The first-load board for this canvas (trinity-enterprise#1416). `build(cols)`
 * returns the arrangement with the info tiles `cols` to a row (null: one row).
 * One row while it can be read (`FIRST_VIEW_MIN_ZOOM` or more); on a canvas too
 * narrow for that (the assistant open beside it) the tiles go two to a row,
 * when that frames the board larger.
 */
export function firstLoadBoard(build, vw, vh, fitOptions = {}, agents = null) {
  const one = build(null)
  if (!vw || !vh) return one
  const z1 = firstLoadView(one, agents, vw, vh, fitOptions).z
  if (z1 >= FIRST_VIEW_MIN_ZOOM) return one
  const two = build(2)
  const z2 = firstLoadView(two, agents, vw, vh, fitOptions).z
  return z2 > z1 ? two : one
}

/**
 * Whether some agent sits in a department that is not the core agents' own: a
 * built system, which opens as the org chart (`orgChartBoard`, ent#1453).
 */
export function hasOwnDepartment(agents) {
  const m = orgMeta(agents)
  const depts = new Set(agents.filter((a) => !a.is_system).map((a) => deptOf(a, m)).filter(Boolean))
  return depts.size > 1
}

/**
 * The view of a first-load board (trinity-enterprise#1446): the whole board
 * (`firstLoadFit`), except on the org chart (ent#1453), where the info tiles and the
 * system agent sit in a row below every one of the person's agents: there,
 * when the whole board cannot be read, the person's agents are framed and
 * the row below is one scroll away. `agents` names who is a person's agent;
 * without it the whole board is framed, as before.
 */
export function firstLoadView(layout, agents, vw, vh, fitOptions = {}) {
  if (agents && !fitOptions.zones) fitOptions = { ...fitOptions, zones: computeZones(layout || {}, agents) }
  const whole = firstLoadFit(layout, vw, vh, fitOptions)
  if (!agents || whole.z >= FIRST_VIEW_MIN_ZOOM) return whole
  const people = new Set(agents.filter((a) => !a.is_system).map((a) => a.name))
  const mine = {}
  const others = []
  for (const [k, p] of Object.entries(layout || {})) {
    if (people.has(k)) mine[k] = p
    else others.push(p)
  }
  const rows = Object.values(mine).map((p) => p.r)
  if (!rows.length || !others.length || !others.every((p) => p.r > Math.max(...rows))) return whole
  const framed = firstLoadFit(mine, vw, vh, fitOptions)
  return framed.z > whole.z ? framed : whole
}

/**
 * The org chart (trinity-enterprise#1453): a top-down tree read from the
 * `reports-to-*` lines, on the same lattice.
 *
 *   - The Chief of Staff (`core[0]`) is the top of the tree; the Company Brain
 *     (`core[1]`, when it answers to the Chief or to nobody) stands directly
 *     under the Chief, as on the first-load board, so its line is one straight
 *     drop (#2066 lines leave a bottom and enter a top; side by side is a loop).
 *   - Everyone else stands one row under the person they report to, each
 *     parent over the middle of its children (the left one of the middle two,
 *     on the lattice, so the parent always stands over one of them).
 *   - Siblings stand in department groups, so a department is never split by
 *     another department's tiles.
 *   - With no Chief, the agents that report to nobody here (or to an agent
 *     that is not here) form the top row.
 *   - Agents with no line (no `reports-to-*` tag and nobody reporting to them)
 *     stand in a row of their own under the tree, each department clear of
 *     the others and under its own frame (`placeLoners`).
 *   - The info tiles and the system agent stand in a row below everything,
 *     like the column board of #1446, so `firstLoadView` frames the people.
 *
 * The lattice is 384px cells; a 1440x900 screen reads four columns at 70%. A
 * department whose reports are all leaves may therefore stand in rows of
 * `wraps[group]` (group = `<parent>|<department>`); a line into its second row
 * runs down the gap beside the column, never across a tile. `flip` mirrors
 * the order of the departments. `orgChartBoard` picks both for a canvas.
 */
function firstLoadOrgTree(agents, meta, core) {
  const m = meta || orgMeta(agents)
  const people = agents.filter((a) => !a.is_system)
  const byName = new Map(people.map((a) => [a.name, a]))
  const coreNames = (core || []).filter((n) => byName.has(n))
  const chief = coreNames[0] || null
  const parent = new Map()
  const names = people.map((a) => a.name).sort()
  const reaches = (from, to) => {
    const seen = new Set()
    for (let n = from; n && !seen.has(n); n = parent.get(n)) {
      if (n === to) return true
      seen.add(n)
    }
    return false
  }
  for (const n of names) {
    const p = managersOf(byName.get(n)).find((x) => x !== n && byName.has(x))
    if (p && !reaches(p, n)) parent.set(n, p)   // a loop is cut where it closes
  }
  const second = coreNames[1]
  const brain = chief && second && (!parent.has(second) || parent.get(second) === chief) ? second : null
  if (brain) parent.set(brain, chief)
  const children = new Map()
  for (const [n, p] of parent) {
    if (!children.has(p)) children.set(p, [])
    children.get(p).push(n)
  }
  const dept = (n) => deptOf(byName.get(n), m) || ''
  const size = (n) => 1 + (children.get(n) || []).reduce((s, k) => s + size(k), 0)
  const roots = []
  const loners = []
  for (const n of names) {
    if (parent.has(n)) continue
    const lined = n === chief || children.has(n) || managersOf(byName.get(n)).length > 0
    ;(lined ? roots : loners).push(n)
  }
  roots.sort((x, y) => (x === chief ? -1 : y === chief ? 1 : 0))
  return { chief, brain, children, roots, loners, dept, size }
}

/** Siblings in department groups: the larger first, then by name, no department last. */
function deptGroups(kids, t, flip) {
  const groups = new Map()
  for (const k of kids) {
    const d = t.dept(k)
    if (!groups.has(d)) groups.set(d, [])
    groups.get(d).push(k)
  }
  const weight = (list) => list.reduce((s, k) => s + t.size(k), 0)
  const order = [...groups.entries()].sort((x, y) => {
    if (!x[0] !== !y[0]) return x[0] ? -1 : 1
    return weight(y[1]) - weight(x[1]) || x[0].localeCompare(y[0])
  })
  if (flip) {
    const named = order.filter(([d]) => d)
    order.splice(0, named.length, ...named.reverse())
  }
  return order
}

/** The departments whose reports are all leaves, with how many: what may wrap. */
function leafGroups(t) {
  const out = []
  for (const [p, kids] of t.children) {
    const leaves = kids.filter((k) => !t.children.has(k) && k !== t.brain)
    const byDept = new Map()
    for (const k of leaves) byDept.set(t.dept(k), (byDept.get(t.dept(k)) || 0) + 1)
    for (const [d, n] of byDept) if (n > 1) out.push({ id: `${p}|${d}`, n })
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

export function orgChartLayout(agents, widgetKeys = [], meta = null, core = [], { wraps = {}, flip = false } = {}) {
  const t = firstLoadOrgTree(agents, meta, core)
  // A block: { w, h, cells: [[name, c, r]] }, its top-left at 0,0.
  const side = (blocks) => {
    const cells = []
    let w = 0
    let h = 0
    for (const b of blocks) {
      for (const [n, c, r] of b.cells) cells.push([n, c + w, r])
      w += b.w
      h = Math.max(h, b.h)
    }
    return { w, h, cells }
  }
  const leafBlock = (names, cols) => ({
    w: cols,
    h: Math.ceil(names.length / cols),
    cells: names.map((n, i) => [n, i % cols, Math.floor(i / cols)]),
  })
  const block = (n) => {
    const kids = (t.children.get(n) || []).filter((k) => k !== t.brain)
    const pieces = []
    for (const [d, list] of deptGroups(kids, t, flip)) {
      const inner = list.filter((k) => t.children.has(k)).sort()
      const leaves = list.filter((k) => !t.children.has(k)).sort()
      const cols = Math.max(1, Math.min(leaves.length, wraps[`${n}|${d}`] || leaves.length))
      pieces.push(side([...inner.map(block), ...(leaves.length ? [leafBlock(leaves, cols)] : [])]))
    }
    if (n === t.chief && t.brain) {
      // The Brain goes in the middle of the row under the Chief, the Chief over it.
      const total = pieces.reduce((s, b) => s + b.w, 0)
      let at = 0
      let best = Infinity
      for (let i = 0, x = 0; i <= pieces.length; x += (pieces[i] ? pieces[i].w : 0), i++) {
        const off = Math.abs(x - total / 2)
        if (off < best) { best = off; at = i }
      }
      pieces.splice(at, 0, { w: 1, h: 1, cells: [[t.brain, 0, 0]] })
    }
    if (!pieces.length) return { w: 1, h: 1, cells: [[n, 0, 0]] }
    const row = side(pieces)
    const pc = n === t.chief && t.brain
      ? row.cells.find(([x]) => x === t.brain)[1]
      : Math.floor((row.w - 1) / 2)
    return { w: row.w, h: 1 + row.h, cells: [[n, pc, 0], ...row.cells.map(([x, c, r]) => [x, c, r + 1])] }
  }
  const tree = side(deptGroups(t.roots, t, flip).flatMap(([, list]) => list.map(block)))
  const out = {}
  for (const [n, c, r] of tree.cells) out[n] = { c, r }
  // No line: rows of their own under the tree, one clear block per department (placeLoners).
  let below = tree.h
  if (t.loners.length) below = placeLoners(out, t, tree.h, Math.max(tree.w, 4))
  const keys = widgetKeys || []
  keys.forEach((k, i) => { out[k] = { c: i, r: below } })
  const system = agents.filter((a) => a.is_system).map((a) => a.name).sort()
  system.forEach((n, i) => { out[n] = { c: (keys.length ? keys.length + 1 : 0) + i, r: below } })
  return out
}

/**
 * The agents with no line, placed into `out` from row `top` (trinity-enterprise#1453).
 * A department's frame is the hull of ALL its agents, the tree's included, so
 * a no-line agent placed blindly stretches its department's frame over
 * whatever stands between. Each group (a department, or none) is one block:
 *   - never beside another group's agent (a free column between them);
 *   - never inside another department's frame;
 *   - never stretching its own frame over an agent of another department or none.
 * Departments that already have a frame in the tree go first (they have the
 * fewest places to stand: under their frame), the rest fill around them.
 * Where no place keeps a frame clean (the tree itself interleaves that
 * department with another), the group still stands clear of its neighbours.
 * Returns the first row under the no-line agents.
 */
function placeLoners(out, t, top, per) {
  const groups = deptGroups(t.loners, t, false).map(([d, l]) => [d, [...l].sort()])
  const framed = (d) => d && Object.keys(out).some((n) => t.dept(n) === d)
  groups.sort((x, y) => (framed(y[0]) ? 1 : 0) - (framed(x[0]) ? 1 : 0))
  const taken = new Map()
  for (const [n, p] of Object.entries(out)) taken.set(`${p.c},${p.r}`, n)
  const hull = (d, extra = []) => {
    const cells = Object.keys(out).filter((n) => t.dept(n) === d).map((n) => out[n]).concat(extra)
    if (!cells.length) return null
    return {
      c0: Math.min(...cells.map((p) => p.c)), c1: Math.max(...cells.map((p) => p.c)),
      r0: Math.min(...cells.map((p) => p.r)), r1: Math.max(...cells.map((p) => p.r)),
    }
  }
  const inside = (h, p) => h && p.c >= h.c0 && p.c <= h.c1 && p.r >= h.r0 && p.r <= h.r1
  const depts = () => new Set(Object.keys(out).map((n) => t.dept(n)).filter(Boolean))
  const span = t.loners.length * 2 + per
  for (const [d, list] of groups) {
    const cellsAt = (c, r, cols) => list.map((_, i) => ({ c: c + (i % cols), r: r + Math.floor(i / cols) }))
    const clear = (cells) => cells.every((p) => !taken.has(`${p.c},${p.r}`) &&
      [-1, 1].every((dx) => {
        const n = taken.get(`${p.c + dx},${p.r}`)
        return !n || (t.dept(n) || '') === d
      }))
    const clean = (cells) => {
      for (const e of depts()) {
        if (e !== d && cells.some((p) => inside(hull(e), p))) return false
      }
      if (!d) return true
      const h = hull(d, cells)
      return Object.keys(out).every((n) => t.dept(n) === d || !inside(h, out[n]))
    }
    let at = null
    let fallback = null
    // One row as wide as it needs (up to the tree's width), then narrower and
    // taller (a frame in the tree may be narrower than the group); within the
    // tree's width first, then past it; row by row from the top.
    for (let cols = Math.min(list.length, per); cols >= 1 && !at; cols--) {
      for (const [lo, hi] of [[0, per - cols], [per - cols + 1, span]]) {
        for (let r = top; r <= top + t.loners.length && !at; r++) {
          for (let c = lo; c <= hi && !at; c++) {
            const cells = cellsAt(c, r, cols)
            if (!clear(cells)) continue
            if (!fallback) fallback = cells
            if (clean(cells)) at = cells
          }
        }
        if (at) break
      }
    }
    list.forEach((n, i) => {
      const p = (at || fallback)[i]
      out[n] = { c: p.c, r: p.r }
      taken.set(`${p.c},${p.r}`, n)
    })
  }
  return Math.max(...t.loners.map((n) => out[n].r)) + 1
}

/** How many lines a choice bends (a leaf past the first row of its wrapped group). */
function bentLines(groups, wraps) {
  return groups.reduce((s, g) => s + g.n - Math.min(g.n, wraps[g.id] || g.n), 0)
}

/**
 * The org chart for this canvas (trinity-enterprise#1453): of the ways the
 * leaf departments may wrap (and the departments' order, mirrored or not), the
 * one that reads at FIRST_VIEW_MIN_ZOOM with the fewest bent lines; when none
 * does, the one framed largest. Without a canvas, the tree with no wraps.
 */
export function orgChartBoard(agents, widgetKeys = [], meta = null, core = [], vw = 0, vh = 0, fitOptions = {}) {
  const build = (o) => orgChartLayout(agents, widgetKeys, meta, core, o)
  if (!vw || !vh) return build({})
  const groups = leafGroups(firstLoadOrgTree(agents, meta, core))
  let combos = [{}]
  const total = groups.reduce((p, g) => p * g.n, 1)
  for (const g of groups) {
    const ks = total <= 256 ? Array.from({ length: g.n }, (_, i) => i + 1) : [g.n, Math.ceil(g.n / 2), 1]
    combos = combos.flatMap((w) => ks.map((k) => ({ ...w, [g.id]: k })))
  }
  let best = null
  for (const wraps of combos) {
    for (const flip of [false, true]) {
      const layout = build({ wraps, flip })
      const z = firstLoadView(layout, agents, vw, vh, fitOptions).z
      const reads = z >= FIRST_VIEW_MIN_ZOOM - 1e-9
      const bent = bentLines(groups, wraps)
      const better = !best ||
        (reads !== best.reads ? reads
          : reads ? bent < best.bent || (bent === best.bent && z > best.z)
          : z > best.z || (z === best.z && bent < best.bent))
      if (better) best = { layout, z, reads, bent }
    }
  }
  return best.layout
}
