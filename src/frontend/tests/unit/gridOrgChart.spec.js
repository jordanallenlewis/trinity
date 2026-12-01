import { describe, it, expect } from 'vitest'
import { arrangeOrgChart, orgLoopCount } from '@/utils/gridOrg'

const agent = (name, ...bosses) => ({ name, tags: bosses.map((b) => `reports-to-${b}`), status: 'stopped' })
const arrange = (agents, layout = null) => arrangeOrgChart(agents, null, layout)

// Seeded PRNG (mulberry32); no Math.random anywhere in the suite.
export function prng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('arrangeOrgChart', () => {
  it('returns an empty layout for an empty fleet and one cell for one agent', () => {
    expect(arrange([])).toEqual({})
    expect(arrange([agent('solo')])).toEqual({ solo: { c: 0, r: 0 } })
  })

  it('puts reports one row below their manager, manager centred', () => {
    const l = arrange([agent('boss'), agent('a', 'boss'), agent('b', 'boss'), agent('c', 'boss')])
    expect(l.a.r).toBe(1)
    expect(l.b.r).toBe(1)
    expect(l.c.r).toBe(1)
    expect([l.a.c, l.b.c, l.c.c]).toEqual([0, 1, 2])
    expect(l.boss).toEqual({ c: 1, r: 0 })
  })

  it('ties go left for an even span', () => {
    const l = arrange([agent('boss'), agent('a', 'boss'), agent('b', 'boss')])
    expect(l.boss.c).toBe(0)
  })

  it('depth is the row offset', () => {
    const l = arrange([agent('top'), agent('mid', 'top'), agent('low', 'mid')])
    expect([l.top.r, l.mid.r, l.low.r]).toEqual([0, 1, 2])
  })

  it('orders roots by subtree size then name, one empty column between', () => {
    const l = arrange([
      agent('zed'), agent('z1', 'zed'),
      agent('amy'), agent('a1', 'amy'),
      agent('big'), agent('b1', 'big'), agent('b2', 'big'),
    ])
    expect(l.big.c).toBeLessThan(l.amy.c)
    expect(l.amy.c).toBeLessThan(l.zed.c)
    expect(l.b1.c).toBe(0)
    expect(l.b2.c).toBe(1)
    expect(l.a1.c).toBe(3) // one empty column (2) between the trees
    expect(l.z1.c).toBe(5)
  })

  it('first manager wins placement; a missing first manager falls to the next', () => {
    const l = arrange([agent('m1'), agent('m2'), agent('kid', 'm2', 'm1')])
    expect(l.kid.r).toBe(l.m2.r + 1)
    const l2 = arrange([agent('m1'), agent('kid', 'ghost', 'm1')])
    expect(l2.kid.r).toBe(l2.m1.r + 1)
  })

  it('breaks a 2-cycle deterministically without throwing', () => {
    const l = arrange([agent('a', 'b'), agent('b', 'a')])
    expect(l.a).toEqual({ c: 0, r: 0 })
    expect(l.b).toEqual({ c: 0, r: 1 })
    expect(orgLoopCount([agent('a', 'b'), agent('b', 'a')])).toBe(2)
  })

  it('breaks a 3-cycle at the member with most reports', () => {
    const agents = [agent('a', 'c'), agent('b', 'a'), agent('c', 'b'), agent('x', 'b'), agent('y', 'b')]
    const l = arrange(agents)
    expect(l.b.r).toBe(0) // b has the most reports
    expect(l.a.r).toBe(2)
    expect(l.c.r).toBe(1)
    expect(orgLoopCount(agents)).toBe(3)
  })

  it('survives a cycle that runs through a second manager', () => {
    const agents = [agent('a', 'root'), agent('root', 'x', 'a'), agent('x', 'root')]
    expect(() => arrange(agents)).not.toThrow()
    expect(Object.keys(arrange(agents)).sort()).toEqual(['a', 'root', 'x'])
    expect(orgLoopCount(agents)).toBe(3)
  })

  it('treats a missing manager as a root, not a loner', () => {
    const l = arrange([agent('lone'), agent('orphan', 'ghost'), agent('boss'), agent('r', 'boss')])
    expect(l.orphan.r).toBe(0)
    expect(l.lone.r).toBeGreaterThan(l.r.r)
  })

  it('puts loners in a block under the trees with one empty row, 8 per row, by name', () => {
    const loners = 'abcdefghij'.split('').map((n) => agent(`l-${n}`))
    const l = arrange([agent('boss'), agent('kid', 'boss'), ...loners])
    expect(l['l-a']).toEqual({ c: 0, r: 3 })
    expect(l['l-h']).toEqual({ c: 7, r: 3 })
    expect(l['l-i']).toEqual({ c: 0, r: 4 })
  })

  it('wraps 7 and 13 leaf reports into rows of 6 under the manager', () => {
    for (const n of [7, 13]) {
      const kids = Array.from({ length: n }, (_, i) => agent(`k${String(i).padStart(2, '0')}`, 'boss'))
      const l = arrange([agent('boss'), ...kids])
      const rows = new Set(kids.map((k) => l[k.name].r))
      expect(rows.size).toBe(Math.ceil(n / 6))
      expect(Math.min(...rows)).toBe(1)
      expect(Math.max(...kids.map((k) => l[k.name].c))).toBe(5)
      expect(l.boss).toEqual({ c: 2, r: 0 })
    }
  })

  it('keeps 6 leaves in one row', () => {
    const kids = Array.from({ length: 6 }, (_, i) => agent(`k${i}`, 'boss'))
    const l = arrange([agent('boss'), ...kids])
    expect(new Set(kids.map((k) => l[k.name].r))).toEqual(new Set([1]))
  })

  it('keeps reports with subtrees side by side while leaves wrap', () => {
    const leaves = Array.from({ length: 7 }, (_, i) => agent(`leaf${i}`, 'boss'))
    const agents = [agent('boss'), agent('s1', 'boss'), agent('s2', 'boss'), agent('g1', 's1'), agent('g2', 's2'), ...leaves]
    const l = arrange(agents)
    expect(l.s1.r).toBe(1)
    expect(l.s2.r).toBe(1)
    expect(l.s1.c).not.toBe(l.s2.c)
    expect(l.g1.r).toBe(2)
    expect(l.leaf0.c).toBeGreaterThan(l.s2.c)
  })

  it('ignores a self-report tag', () => {
    const l = arrange([agent('me', 'me'), agent('other')])
    expect(l.me).toEqual({ c: 0, r: 0 }) // a loner, not its own report
    expect(l.other).toEqual({ c: 1, r: 0 })
    expect(orgLoopCount([agent('me', 'me')])).toBe(0)
  })

  it('keeps info tiles in place and moves the chart as one rigid block', () => {
    const agents = [agent('boss'), agent('a', 'boss'), agent('b', 'boss')]
    const free = arrange(agents)
    const l = arrange(agents, { 'widget:clock': { c: 1, r: 0 } })
    expect(l['widget:clock']).toEqual({ c: 1, r: 0 })
    const cells = new Set(Object.entries(l).map(([k, p]) => `${p.c},${p.r}`))
    expect(cells.size).toBe(4)
    const dc = l.boss.c - free.boss.c
    const dr = l.boss.r - free.boss.r
    for (const n of ['a', 'b']) {
      expect(l[n].c - free[n].c).toBe(dc)
      expect(l[n].r - free[n].r).toBe(dr)
    }
  })

  it('is idempotent and deterministic under input shuffles', () => {
    const agents = [
      agent('boss'), agent('a', 'boss'), agent('b', 'boss', 'a'), agent('c', 'a'),
      agent('x', 'y'), agent('y', 'x'), agent('lone'), agent('o', 'ghost'),
    ]
    const widgets = { 'widget:w': { c: 0, r: 0 } }
    const once = arrange(agents, widgets)
    expect(arrange(agents, once)).toEqual(once)
    const rnd = prng(7)
    for (let i = 0; i < 20; i++) {
      const shuffled = [...agents].sort(() => rnd() - 0.5)
      expect(arrange(shuffled, widgets)).toEqual(once)
    }
  })
})

/** Random fleet for the property tests (seeded; cycles, second managers, ghosts). */
export function randomFleet(seed) {
  const rnd = prng(seed)
  const n = 1 + Math.floor(rnd() * 60)
  const names = Array.from({ length: n }, (_, i) => `ag${i}`)
  const agents = names.map((name) => {
    const bosses = []
    const k = rnd() < 0.3 ? 0 : rnd() < 0.8 ? 1 : 2
    for (let i = 0; i < k; i++) {
      const pick = rnd()
      bosses.push(pick < 0.08 ? 'ghost' : pick < 0.12 ? name : names[Math.floor(rnd() * n)])
    }
    return agent(name, ...bosses)
  })
  const widgets = {}
  const w = Math.floor(rnd() * 5)
  const used = new Set()
  for (let i = 0; i < w; i++) {
    const p = { c: Math.floor(rnd() * 6), r: Math.floor(rnd() * 4) }
    if (used.has(`${p.c},${p.r}`)) continue
    used.add(`${p.c},${p.r}`)
    widgets[`widget:w${i}`] = p
  }
  return { agents, widgets }
}

describe('arrangeOrgChart properties (200 seeded fleets)', () => {
  it('places everything once, keeps info tiles, points first-manager edges up', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const { agents, widgets } = randomFleet(seed)
      const l = arrange(agents, widgets)
      const cells = new Set()
      for (const [k, p] of Object.entries(l)) {
        const key = `${p.c},${p.r}`
        expect(cells.has(key), `seed ${seed}: shared cell ${key}`).toBe(false)
        cells.add(key)
      }
      for (const a of agents) expect(l[a.name], `seed ${seed}`).toBeTruthy()
      for (const [k, p] of Object.entries(widgets)) expect(l[k]).toEqual(p)
      expect(Object.keys(l).length).toBe(agents.length + Object.keys(widgets).length)
      expect(arrange(agents, l), `seed ${seed}: idempotent`).toEqual(l)
      if (orgLoopCount(agents) === 0) {
        const names = new Set(agents.map((a) => a.name))
        for (const a of agents) {
          const m = a.tags.map((t) => t.slice(11)).find((x) => x !== a.name && names.has(x))
          if (m) expect(l[a.name].r, `seed ${seed}: ${a.name}`).toBeGreaterThan(l[m].r)
        }
      }
    }
  })
})
