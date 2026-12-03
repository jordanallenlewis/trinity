import { describe, it, expect } from 'vitest'
import {
  LINE_STYLES,
  DEFAULT_LINE_STYLE,
  normalizeLineStyle,
  normalizeOrgPrefs,
  edgePath,
  computeEdges,
  connectDraftGeometry,
  arrowheadPath,
} from '@/utils/gridOrg'
import { CELL_W, CELL_H, GAP_X, GAP_Y } from '@/utils/gridLayout'

const agent = (name, tags = []) => ({ name, tags, status: 'stopped' })
const reports = (name, boss) => agent(name, [`reports-to-${boss}`])

/** Parse an M/H/V/L path into absolute points (curves are not accepted). */
function points(d) {
  const t = d.trim().split(/\s+/)
  const pts = []
  let x = 0
  let y = 0
  for (let i = 0; i < t.length; ) {
    const c = t[i++]
    if (c === 'M' || c === 'L') {
      x = Number(t[i++])
      y = Number(t[i++])
    } else if (c === 'H') x = Number(t[i++])
    else if (c === 'V') y = Number(t[i++])
    else throw new Error(`unexpected command ${c} in ${d}`)
    pts.push({ x, y, c })
  }
  return pts
}

/** The three vertices of an arrowhead polygon, tip first. */
function head(ah) {
  const n = ah.match(/-?\d+(\.\d+)?/g).map(Number)
  return [
    { x: n[0], y: n[1] },
    { x: n[2], y: n[3] },
    { x: n[4], y: n[5] },
  ]
}
/** Direction the head points (tip minus base midpoint), in degrees. */
function headAngle(ah) {
  const [tip, a, b] = head(ah)
  const bx = (a.x + b.x) / 2
  const by = (a.y + b.y) / 2
  return (Math.atan2(tip.y - by, tip.x - bx) * 180) / Math.PI
}

describe('line style pref', () => {
  it('defaults to curved and rejects unknown values', () => {
    expect(DEFAULT_LINE_STYLE).toBe('curved')
    expect(LINE_STYLES).toEqual(['curved', 'straight', 'direct'])
    expect(normalizeLineStyle(undefined)).toBe('curved')
    expect(normalizeLineStyle('wavy')).toBe('curved')
    expect(normalizeLineStyle('direct')).toBe('direct')
  })

  it('older saved prefs (no lineStyle) read as before, with no new key', () => {
    expect(normalizeOrgPrefs({ zones: false, lines: true })).toEqual({ zones: false, lines: true })
    expect(normalizeOrgPrefs(null)).toEqual({ zones: true, lines: true })
    expect(normalizeOrgPrefs('junk')).toEqual({ zones: true, lines: true })
  })

  it('keeps a non-default style and drops a default or invalid one', () => {
    expect(normalizeOrgPrefs({ zones: true, lines: true, lineStyle: 'straight' }).lineStyle).toBe('straight')
    expect(normalizeOrgPrefs({ lineStyle: 'direct' }).lineStyle).toBe('direct')
    expect('lineStyle' in normalizeOrgPrefs({ lineStyle: 'curved' })).toBe(false)
    expect('lineStyle' in normalizeOrgPrefs({ lineStyle: 'zigzag' })).toBe(false)
  })
})

describe('edgePath straight (orthogonal)', () => {
  const to = { x: 400, y: 100, vertical: true, s: -1 } // manager above, head points up

  it('uses only H/V segments, ends on the manager, head along the last segment', () => {
    const p = edgePath('straight', { x: 100, y: 300 }, to)
    const pts = points(p.d)
    expect(pts.every((q) => ['M', 'H', 'V'].includes(q.c))).toBe(true)
    expect(pts[pts.length - 1]).toMatchObject({ x: 400, y: 100 })
    expect(p.tip).toEqual({ x: 400, y: 100 })
    expect(p.angle).toBe(-90)
    expect(headAngle(p.ah)).toBeCloseTo(-90, 5)
    expect(p.ah.startsWith('M 400 100')).toBe(true)
  })

  it('goes vertical, one horizontal bus, vertical (an elbow, not a diagonal)', () => {
    const p = edgePath('straight', { x: 100, y: 300 }, to)
    expect(p.d).toBe('M 100 300 V 200 H 400 V 100')
  })

  it('siblings share one bus level and one trunk', () => {
    const a = { x: 100, y: 300 }
    const b = { x: 700, y: 300 }
    const pa = edgePath('straight', a, to, [b])
    const pb = edgePath('straight', b, to, [a])
    expect(pa.d).toBe('M 100 300 V 200 H 400 V 100')
    expect(pb.d).toBe('M 700 300 V 200 H 400 V 100')
    // same trunk: the final drop from the bus into the manager is identical
    expect(pa.d.split(' H ')[1].split(' ').slice(1).join(' ')).toBe(pb.d.split(' H ')[1].split(' ').slice(1).join(' '))
  })

  it('siblings in different rows still agree on the bus (nearest report decides)', () => {
    const near = { x: 100, y: 250 }
    const far = { x: 700, y: 500 }
    const pn = edgePath('straight', near, to, [far])
    const pf = edgePath('straight', far, to, [near])
    expect(points(pn.d)[1].y).toBe(points(pf.d)[1].y)
    expect(points(pn.d)[1].y).toBe(175)
  })

  it('hit path leaves the shared trunk out, so a trunk click cannot hit a sibling', () => {
    const p = edgePath('straight', { x: 100, y: 300 }, to)
    expect(p.hit).toBe('M 100 300 V 200 H 400')
  })

  it('same column: one straight vertical run, no elbow', () => {
    const p = edgePath('straight', { x: 400, y: 300 }, to)
    expect(p.d).toBe('M 400 300 V 100')
    expect(points(p.d)).toHaveLength(2)
    expect(headAngle(p.ah)).toBeCloseTo(-90, 5)
  })

  it('manager below the report: head points down', () => {
    const p = edgePath('straight', { x: 100, y: 100 }, { x: 400, y: 300, vertical: true, s: 1 })
    expect(p.d).toBe('M 100 100 V 200 H 400 V 300')
    expect(p.angle).toBe(90)
    expect(headAngle(p.ah)).toBeCloseTo(90, 5)
  })

  it('same row (horizontal arrival): H, one vertical bus, H', () => {
    const p = edgePath('straight', { x: 100, y: 200 }, { x: 500, y: 200, vertical: false, s: 1 })
    expect(p.d).toBe('M 100 200 H 500')
    expect(p.angle).toBe(0)
    const q = edgePath('straight', { x: 100, y: 200 }, { x: 500, y: 320, vertical: false, s: 1 })
    expect(q.d).toBe('M 100 200 H 300 V 320 H 500')
    expect(headAngle(q.ah)).toBeCloseTo(0, 5)
    const r = edgePath('straight', { x: 500, y: 200 }, { x: 100, y: 320, vertical: false, s: -1 })
    expect(headAngle(r.ah)).toBeCloseTo(180, 5)
  })
})

describe('edgePath direct', () => {
  it('is one straight segment with the head on the manager along its angle', () => {
    const p = edgePath('direct', { x: 0, y: 0 }, { x: 100, y: 100 })
    expect(p.d).toBe('M 0 0 L 100 100')
    expect(p.angle).toBe(45)
    expect(headAngle(p.ah)).toBeCloseTo(45, 1)
    expect(head(p.ah)[0]).toEqual({ x: 100, y: 100 })
  })
  it('head angle follows every direction', () => {
    for (const [x, y, deg] of [[10, 0, 0], [0, 10, 90], [-10, 0, 180], [0, -10, -90]]) {
      const p = edgePath('direct', { x: 0, y: 0 }, { x, y })
      expect(p.angle).toBe(deg)
      expect(headAngle(p.ah)).toBeCloseTo(deg, 1)
    }
  })
  it('zero length does not produce NaN', () => {
    const p = edgePath('direct', { x: 5, y: 5 }, { x: 5, y: 5 })
    expect(p.d).not.toMatch(/NaN/)
    expect(p.ah).not.toMatch(/NaN/)
  })
})

describe('edgePath curved is the original look', () => {
  it('matches the arrival-axis head and a cubic path', () => {
    const p = edgePath('curved', { x: 192, y: 266 }, { x: 192, y: 216, vertical: true, s: -1 })
    expect(p.d.startsWith('M 192 266 C')).toBe(true)
    expect(p.ah).toBe(arrowheadPath(192, 216, true, -1))
    expect(p.angle).toBe(-90)
  })
  it('an unknown style falls back to curved', () => {
    expect(edgePath('wavy', { x: 0, y: 0 }, { x: 0, y: 100 }).d).toContain(' C ')
  })
})

describe('computeEdges per style', () => {
  const COLW = CELL_W + GAP_X
  const ROWH = CELL_H + GAP_Y
  const cx = (c) => c * COLW + CELL_W / 2
  const roster = [agent('boss'), reports('r1', 'boss'), reports('r2', 'boss'), reports('r3', 'boss')]

  it('curved is the default and unchanged', () => {
    const layout = { boss: { c: 1, r: 0 }, r1: { c: 0, r: 1 }, r2: { c: 1, r: 1 }, r3: { c: 2, r: 1 }, }
    const a = computeEdges(layout, roster)
    const b = computeEdges(layout, roster, 'curved')
    expect(a.map((e) => e.d)).toEqual(b.map((e) => e.d))
    expect(a[0].d).toContain(' C ')
    expect(a[0].hit).toBe(a[0].d)
  })

  it('straight: every path is orthogonal and the three reports share the manager trunk and bus', () => {
    const layout = { boss: { c: 1, r: 0 }, r1: { c: 0, r: 2 }, r2: { c: 1, r: 2 }, r3: { c: 2, r: 2 } }
    const edges = computeEdges(layout, roster, 'straight')
    expect(edges).toHaveLength(3)
    for (const e of edges) {
      const pts = points(e.d)
      expect(pts.every((q) => ['M', 'H', 'V'].includes(q.c))).toBe(true)
      const last = pts[pts.length - 1]
      expect(last.x).toBe(cx(1))
      expect(last.y).toBe(CELL_H)
      expect(headAngle(e.ah)).toBeCloseTo(-90, 5)
    }
    const side = edges.filter((e) => e.report !== 'r2')
    const buses = side.map((e) => points(e.d)[1].y)
    expect(new Set(buses).size).toBe(1)
    expect(buses[0]).toBe((CELL_H + 2 * ROWH) / 2)
    const trunkXs = side.map((e) => points(e.d).slice(-1)[0].x)
    expect(new Set(trunkXs).size).toBe(1)
  })

  it('straight: same column is a single vertical run', () => {
    const layout = { boss: { c: 0, r: 0 }, r1: { c: 0, r: 2 } }
    const [e] = computeEdges(layout, [agent('boss'), reports('r1', 'boss')], 'straight')
    expect(points(e.d)).toHaveLength(2)
    expect(e.d).toMatch(/^M 192 \d+ V 216$/)
  })

  it('straight: same row uses the horizontal axis and ends on the side of the manager', () => {
    const layout = { boss: { c: 2, r: 0 }, r1: { c: 0, r: 0 } }
    const [e] = computeEdges(layout, [agent('boss'), reports('r1', 'boss')], 'straight')
    expect(e.d).toBe(`M ${CELL_W} ${CELL_H / 2} H ${2 * COLW}`)
    expect(headAngle(e.ah)).toBeCloseTo(0, 5)
  })

  it('manager below its report: the head points down into the manager', () => {
    const layout = { boss: { c: 0, r: 2 }, r1: { c: 1, r: 0 } }
    for (const style of ['curved', 'straight']) {
      const [e] = computeEdges(layout, [agent('boss'), reports('r1', 'boss')], style)
      expect(headAngle(e.ah)).toBeCloseTo(90, 5)
      expect(e.angle).toBe(90)
    }
  })

  it('manager in another zone (far apart) still routes and keeps the head on the manager', () => {
    const layout = { boss: { c: 9, r: 0 }, r1: { c: 0, r: 7 } }
    const roster2 = [agent('boss', ['dept-ops']), agent('r1', ['dept-eng', 'reports-to-boss'])]
    for (const style of LINE_STYLES) {
      const [e] = computeEdges(layout, roster2, style)
      expect(e.d).not.toMatch(/NaN/)
      expect(e.ah).not.toMatch(/NaN/)
      expect(head(e.ah)[0].x).toBeGreaterThan(0)
    }
    const [s] = computeEdges(layout, roster2, 'straight')
    expect(points(s.d).every((q) => ['M', 'H', 'V'].includes(q.c))).toBe(true)
  })

  it('direct: a single segment between the tile edges, head at the manager along the segment', () => {
    const layout = { boss: { c: 0, r: 0 }, r1: { c: 1, r: 1 } }
    const [e] = computeEdges(layout, [agent('boss'), reports('r1', 'boss')], 'direct')
    const pts = points(e.d)
    expect(pts).toHaveLength(2)
    expect(pts[0].c).toBe('M')
    expect(pts[1].c).toBe('L')
    // Both ends sit on a tile boundary, none inside a tile.
    const onEdge = (p, c, r) => {
      const x0 = c * COLW
      const y0 = r * ROWH
      const inX = p.x >= x0 - 0.01 && p.x <= x0 + CELL_W + 0.01
      const inY = p.y >= y0 - 0.01 && p.y <= y0 + CELL_H + 0.01
      const border = [x0, x0 + CELL_W].some((v) => Math.abs(p.x - v) < 0.02) || [y0, y0 + CELL_H].some((v) => Math.abs(p.y - v) < 0.02)
      return inX && inY && border
    }
    expect(onEdge(pts[0], 1, 1)).toBe(true)
    expect(onEdge(pts[1], 0, 0)).toBe(true)
    const ang = (Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x) * 180) / Math.PI
    expect(headAngle(e.ah)).toBeCloseTo(ang, 0)
    expect(head(e.ah)[0]).toEqual({ x: pts[1].x, y: pts[1].y })
  })

  it('every style keeps ids, endpoints and the hover chip anchor', () => {
    const layout = { boss: { c: 0, r: 0 }, r1: { c: 0, r: 1 } }
    for (const style of LINE_STYLES) {
      const [e] = computeEdges(layout, [agent('boss'), reports('r1', 'boss')], style)
      expect(e.id).toBe('r1→boss')
      expect(Number.isFinite(e.mid.x) && Number.isFinite(e.mid.y)).toBe(true)
      expect(typeof e.hit).toBe('string')
    }
  })
})

describe('connect draft follows the style', () => {
  it('curved is unchanged', () => {
    const g = connectDraftGeometry('add-report', 100, 200, 100, 400)
    expect(g.d).toContain(' C ')
    expect(g.head).toBe('source')
  })
  it('straight draws an orthogonal elbow with the head at the manager', () => {
    const g = connectDraftGeometry('reports-to', 100, 300, 400, 50, 'straight')
    expect(points(g.d).every((q) => ['M', 'H', 'V'].includes(q.c))).toBe(true)
    expect(g.head).toBe('cursor')
    expect(head(g.ah)[0]).toEqual({ x: 400, y: 50 })
    expect(headAngle(g.ah)).toBeCloseTo(-90, 5)
  })
  it('direct draws a segment, head on the manager end', () => {
    const g = connectDraftGeometry('add-report', 100, 200, 300, 400, 'direct')
    expect(g.d).toBe('M 300 400 L 100 200')
    expect(g.head).toBe('source')
    expect(head(g.ah)[0]).toEqual({ x: 100, y: 200 })
    expect(headAngle(g.ah)).toBeCloseTo(-135, 0)
  })
})
