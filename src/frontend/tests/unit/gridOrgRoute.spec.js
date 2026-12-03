import { describe, it, expect } from 'vitest'
import { arrangeOrgChart, computeEdges, routeOrgEdges, nearestEdgeAt, edgeDistance, TILE_KEEP_OUT } from '@/utils/gridOrg'
import { CELL_W, CELL_H, GAP_X, GAP_Y, cellXY } from '@/utils/gridLayout'
import { agent, randomFleet } from './helpers/orgFleets'

const rectOf = (p) => {
  const [x, y] = cellXY(p.c, p.r)
  return {
    x0: x - TILE_KEEP_OUT.left,
    y0: y - TILE_KEEP_OUT.top,
    x1: x + CELL_W + TILE_KEEP_OUT.right,
    y1: y + CELL_H + TILE_KEEP_OUT.bottom,
  }
}

/** Closed-rect intersection of an axis-aligned segment, as a list of its end points. */
function hits(a, b, r) {
  const lo = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y) }
  const hi = { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y) }
  const x0 = Math.max(lo.x, r.x0)
  const x1 = Math.min(hi.x, r.x1)
  const y0 = Math.max(lo.y, r.y0)
  const y1 = Math.min(hi.y, r.y1)
  if (x0 > x1 || y0 > y1) return null
  return { x0, x1, y0, y1 }
}

/**
 * Fails when a segment enters the keep-out rect of any tile (cell plus avatar,
 * ports and clearance). The one allowed contact: the vertical stub on the
 * centre line of the edge's own report tile or manager tile, and only in the
 * margin band above or below the cell (it may touch the cell's edge, never
 * enter the cell).
 */
function assertClear(edge, layout, label) {
  const pts = edge.points
  const own = new Map(
    [edge.report, edge.manager].map((k) => {
      const [x, y] = cellXY(layout[k].c, layout[k].r)
      return [k, { cx: x + CELL_W / 2, top: y, bottom: y + CELL_H }]
    })
  )
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]
    const b = pts[i + 1]
    expect(a.x === b.x || a.y === b.y, `${label}: segment ${i} not axis-aligned`).toBe(true)
    for (const [k, p] of Object.entries(layout)) {
      const h = hits(a, b, rectOf(p))
      if (!h) continue
      const o = own.get(k)
      const stub = !!o && h.x0 === h.x1 && h.x0 === o.cx && (h.y1 <= o.top || h.y0 >= o.bottom)
      expect(stub, `${label}: ${edge.id} segment ${i} enters the keep-out of tile ${k}`).toBe(true)
    }
  }
}

function inGap(pt, other) {
  // Every interior vertex sits strictly inside a row gap and/or a column gap.
  const gx = ((pt.x % (CELL_W + GAP_X)) + CELL_W + GAP_X) % (CELL_W + GAP_X)
  const gy = ((pt.y % (CELL_H + GAP_Y)) + CELL_H + GAP_Y) % (CELL_H + GAP_Y)
  return { inColGap: gx > CELL_W && gx < CELL_W + GAP_X, inRowGap: gy > CELL_H && gy < CELL_H + GAP_Y, other }
}

describe('routeOrgEdges', () => {
  const agents = [agent('boss'), agent('a', 'boss'), agent('b', 'boss'), agent('c', 'a')]
  const layout = arrangeOrgChart(agents, null)

  it('draws report top centre to manager bottom centre with the head at the manager', () => {
    const edges = routeOrgEdges(layout, agents)
    expect(edges.map((e) => e.id).sort()).toEqual(['a→boss', 'b→boss', 'c→a'])
    const e = edges.find((x) => x.id === 'a→boss')
    const [rx, ry] = cellXY(layout.a.c, layout.a.r)
    const [mx, my] = cellXY(layout.boss.c, layout.boss.r)
    expect(e.points[0]).toEqual({ x: rx + CELL_W / 2, y: ry })
    expect(e.points.at(-1)).toEqual({ x: mx + CELL_W / 2, y: my + CELL_H })
    const tip = e.ah.match(/^M (-?[\d.]+) (-?[\d.]+)/)
    expect([Number(tip[1]), Number(tip[2])]).toEqual([e.points.at(-1).x, e.points.at(-1).y])
    expect(e.angle).toBe(-90)
  })

  it('keeps every segment axis-aligned and every bend inside a lattice gap', () => {
    for (const e of routeOrgEdges(layout, agents)) {
      assertClear(e, layout, 'tree')
      for (const p of e.points.slice(1, -1)) {
        const g = inGap(p)
        expect(g.inRowGap || g.inColGap).toBe(true)
      }
    }
  })

  it('siblings of one manager share one bus', () => {
    const edges = routeOrgEdges(layout, agents)
    const ys = edges.filter((e) => e.manager === 'boss' && e.points.length === 4).map((e) => e.points[1].y)
    expect(ys.length).toBeGreaterThan(0)
    expect(new Set(ys).size).toBe(1)
  })

  it('separates parallel buses of different managers in one row gap', () => {
    const fleet = [agent('m1'), agent('m2'), agent('x', 'm1'), agent('y', 'm2'), agent('z', 'm1', 'm2')]
    const l = arrangeOrgChart(fleet, null)
    const edges = routeOrgEdges(l, fleet)
    for (const e of edges) assertClear(e, l, 'parallel')
  })

  it('computeEdges uses the router only when asked, and only for straight', () => {
    expect(computeEdges(layout, agents, 'straight', { routed: true })[0].routed).toBe(true)
    expect(computeEdges(layout, agents, 'straight')[0].routed).toBeUndefined()
    expect(computeEdges(layout, agents, 'curved', { routed: true })[0].routed).toBeUndefined()
    expect(computeEdges(layout, agents, 'direct', { routed: true })[0].routed).toBeUndefined()
  })

  it('keeps every line off the avatar and ports with one manager and eight leaf reports', () => {
    const kids = Array.from({ length: 8 }, (_, i) => agent(`k${i}`, 'boss'))
    const fleet = [agent('boss'), ...kids]
    const l = arrangeOrgChart(fleet, null)
    const edges = routeOrgEdges(l, fleet)
    expect(edges).toHaveLength(8)
    for (const e of edges) assertClear(e, l, 'eight leaves')
  })

  it('routes wrapped fan-out rows through a side trunk', () => {
    const kids = Array.from({ length: 13 }, (_, i) => agent(`k${String(i).padStart(2, '0')}`, 'boss'))
    const fleet = [agent('boss'), ...kids]
    const l = arrangeOrgChart(fleet, null)
    const edges = routeOrgEdges(l, fleet)
    expect(edges).toHaveLength(13)
    for (const e of edges) assertClear(e, l, 'fanout')
  })
})

describe('routeOrgEdges properties (200 seeded fleets)', () => {
  it('no segment of any line touches a tile except at its own attach points', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const { agents, widgets } = randomFleet(seed)
      const l = arrangeOrgChart(agents, null, widgets)
      const edges = routeOrgEdges(l, agents)
      const expected = new Set()
      for (const a of agents) {
        for (const m of a.tags.map((t) => t.slice(11))) if (m !== a.name && l[m]) expected.add(`${a.name}→${m}`)
      }
      expect(new Set(edges.map((e) => e.id)), `seed ${seed}`).toEqual(expected)
      for (const e of edges) assertClear(e, l, `seed ${seed}`)
    }
  })
})

describe('nearestEdgeAt', () => {
  const line = (id, pts) => ({ id, points: pts.map(([x, y]) => ({ x, y })) })

  it('returns null with no edges or when nothing is within reach', () => {
    expect(nearestEdgeAt([], { x: 0, y: 0 }, 7)).toBeNull()
    expect(nearestEdgeAt([line('a', [[0, 0], [100, 0]])], { x: 50, y: 20 }, 7)).toBeNull()
  })

  it('returns the only line under the point', () => {
    const a = line('a', [[0, 0], [100, 0], [100, 50]])
    expect(nearestEdgeAt([a], { x: 50, y: 5 }, 7)).toBe(a)
  })

  it('picks the line whose path is nearest, whichever is drawn on top', () => {
    const a = line('a', [[0, 0], [100, 0]])
    const b = line('b', [[0, 10], [100, 10]])
    expect(nearestEdgeAt([a, b], { x: 50, y: 3 }, 7)).toBe(a)
    expect(nearestEdgeAt([b, a], { x: 50, y: 3 }, 7)).toBe(a)
    expect(nearestEdgeAt([a, b], { x: 50, y: 8 }, 7)).toBe(b)
  })

  it('breaks an exact tie for the line drawn later (the one the browser reports)', () => {
    const a = line('a', [[0, 0], [100, 0]])
    const b = line('b', [[0, 10], [100, 10]])
    expect(nearestEdgeAt([a, b], { x: 50, y: 5 }, 7)).toBe(b)
  })

  it('ignores the arrowhead segment the press area leaves out', () => {
    const a = line('a', [[0, 0], [100, 0], [100, 80]])
    expect(nearestEdgeAt([a], { x: 100, y: 60 }, 7)).toBeNull()
  })

  it('leaves lines without routed points to the browser', () => {
    expect(nearestEdgeAt([{ id: 'c', d: 'M 0 0' }], { x: 0, y: 0 }, 7)).toBeNull()
  })
})

describe('a press on a drawn line resolves to that line (packed lanes)', () => {
  // Press stroke is 14 wide: half of it is the reach.
  const REACH = 7
  const own = (e) => (e.points.length > 2 ? e.points.slice(0, -1) : e.points)
  for (const n of [13, 19, 25]) {
    it(`${n} leaf reports: no press lands on a neighbour`, () => {
      const kids = Array.from({ length: n }, (_, i) => agent(`k${String(i).padStart(2, '0')}`, 'boss'))
      const fleet = [agent('boss'), ...kids]
      const l = arrangeOrgChart(fleet, null)
      const edges = routeOrgEdges(l, fleet)
      let wrong = 0
      let tried = 0
      for (const e of edges) {
        const pts = own(e)
        for (let i = 0; i + 1 < pts.length; i++) {
          const a = pts[i]
          const b = pts[i + 1]
          const len = Math.hypot(b.x - a.x, b.y - a.y)
          for (let s = 0; s <= len; s += 3) {
            const p = { x: a.x + ((b.x - a.x) * s) / len, y: a.y + ((b.y - a.y) * s) / len }
            tried++
            if (nearestEdgeAt(edges, p, REACH)?.id !== e.id) {
              // A point shared by two lines (a common trunk) is theirs to share.
              const other = nearestEdgeAt(edges, p, REACH)
              const shared = other && edgeDistance(other, p) < 1e-6 && edgeDistance(e, p) < 1e-6
              if (!shared) wrong++
            }
          }
        }
      }
      expect(tried).toBeGreaterThan(0)
      expect(wrong).toBe(0)
    })
  }
})
