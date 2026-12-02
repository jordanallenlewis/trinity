import { describe, it, expect, vi } from 'vitest'
import { createWirePick } from '@/composables/useWirePick'

// Two packed lanes: vertical runs 2 px apart, each press area 7 px either side.
const lane = (id, x) => ({ id, points: [{ x, y: 0 }, { x, y: 200 }] })
const A = lane('a→m', 100)
const B = lane('b→m', 102)
const EDGES = [A, B]

const ctm = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }
const at = (clientX, clientY = 50) => ({
  clientX,
  clientY,
  currentTarget: { getScreenCTM: () => ({ ...ctm, inverse: () => ctm }) },
})

function setup() {
  const state = { hover: null, removed: [] }
  const pick = createWirePick({
    edges: () => EDGES,
    reach: 7,
    setHover: (e) => { state.hover = e },
    clearHover: () => { state.hover = null },
    remove: (e) => state.removed.push(e),
    swallowClick: () => false,
  })
  return { pick, state }
}

describe('createWirePick', () => {
  it('a click removes the nearest line, not the path the browser reported', () => {
    const { pick, state } = setup()
    pick.onClick(A, at(101.8))
    expect(state.removed).toEqual([B])
  })

  it('hover names the same line the click at that point removes', () => {
    const { pick, state } = setup()
    for (const x of [99, 100.4, 100.9, 101.1, 101.8, 103]) {
      pick.onMove(A, at(x))
      const hovered = state.hover
      pick.onClick(A, at(x))
      expect(state.removed.at(-1)).toBe(hovered)
    }
    pick.onMove(A, at(101.8))
    expect(state.hover).toBe(B)
  })

  it('picks at the press point, not the floored click point', () => {
    const state = { removed: [] }
    const pick = createWirePick({
      edges: () => EDGES, reach: 7, setHover() {}, clearHover() {},
      remove: (e) => state.removed.push(e), swallowClick: () => false,
      clickPoint: () => ({ x: 101.2, y: 50 }),
    })
    // The click point alone is nearer A; the press landed nearer B.
    pick.onClick(A, at(100.9))
    expect(state.removed).toEqual([B])
  })

  it('falls back to the reported line when nothing is in reach', () => {
    const { pick, state } = setup()
    pick.onClick(A, at(300))
    expect(state.removed).toEqual([A])
  })

  it('a click that ends a pan removes nothing', () => {
    const state = { removed: [] }
    const pick = createWirePick({
      edges: () => EDGES, reach: 7, setHover() {}, clearHover() {},
      remove: (e) => state.removed.push(e), swallowClick: () => true,
    })
    pick.onClick(A, at(101))
    expect(state.removed).toEqual([])
  })

  it('leaving the layer clears the hover', () => {
    const { pick, state } = setup()
    pick.onMove(A, at(101))
    pick.onLeave()
    expect(state.hover).toBeNull()
  })
})
