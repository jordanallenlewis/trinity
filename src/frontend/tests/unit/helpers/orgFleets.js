export const agent = (name, ...bosses) => ({ name, tags: bosses.map((b) => `reports-to-${b}`), status: 'stopped' })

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

