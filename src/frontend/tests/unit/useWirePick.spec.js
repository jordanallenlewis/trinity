import { describe, it, expect, vi } from 'vitest'
import { createWirePick } from '@/composables/useWirePick'
import { WIRE_PAN_SLOP } from '@/composables/useWirePress'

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

import { createWirePress } from '@/composables/useWirePress'

// The real press state drives the pick, as FleetGrid wires it.
function setup(edges = EDGES) {
  const state = { hover: null, removed: [] }
  const wire = createWirePress()
  const pick = createWirePick({
    edges: () => edges,
    reach: 7,
    setHover: (e) => { state.hover = e },
    clearHover: () => { state.hover = null },
    remove: (e) => state.removed.push(e),
    swallowClick: () => wire.swallowClick(),
    pressedLine: () => wire.pressedLine(),
    takeClick: (ev) => wire.takeClick(ev),
  })
  const down = (reported, x, y = 50, hit) => {
    const ev = at(x, y)
    wire.begin({ pointerId: 1, clientX: x, clientY: y }, pick.press(reported, ev), hit)
  }
  const up = (x = 0, y = 50, target) => wire.end({ pointerId: 1, type: 'pointerup', clientX: x, clientY: y, target })
  const move = (x, y = 50) => wire.move({ pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: x, clientY: y })
  return { pick, state, wire, down, up, move }
}

describe('createWirePick', () => {
  it('a press names the nearest line at the press point, not the path the browser reported', () => {
    const { state, down } = setup()
    down(A, 101.8)
    expect(state.hover).toBe(B)
  })

  it('the click removes the pressed line, not its packed neighbour, after a drift inside the slop', () => {
    const { pick, state, down, move, up } = setup()
    // Press nearer B; release 1.5 px away, where A is nearer.
    down(A, 101.2)
    expect(move(99.7)).toBeNull()
    up(99.7)
    pick.onClick()
    expect(state.removed).toEqual([B])
  })

  it('the chip stays on the pressed line while the pointer moves inside the slop', () => {
    const { pick, state, down } = setup()
    down(A, 101.2)
    pick.onMove(A, at(99.7))
    expect(state.hover).toBe(B)
  })

  it('a press that turns into a pan removes nothing', () => {
    const { pick, state, down, move, up } = setup()
    down(A, 101.2)
    expect(move(101.2 + WIRE_PAN_SLOP + 10)).not.toBeNull()
    up()
    pick.onClick()
    expect(state.removed).toEqual([])
  })

  it('a click with no press removes nothing', () => {
    const { pick, state } = setup()
    pick.onClick()
    expect(state.removed).toEqual([])
  })

  it('a click after the press was reset, cancelled or lost focus removes nothing', () => {
    for (const clear of [(s) => s.wire.reset(), (s) => s.wire.end(), (s) => s.wire.end({ pointerId: 1, type: 'pointercancel' })]) {
      const s = setup()
      s.down(A, 100)
      clear(s)
      s.pick.onClick()
      expect(s.state.removed).toEqual([])
    }
  })

  it('a click removes the pressed line once', () => {
    const { pick, state, down, up } = setup()
    down(A, 100)
    up()
    pick.onClick()
    pick.onClick()
    expect(state.removed).toEqual([A])
  })

  it('falls back to the reported line when nothing is in reach', () => {
    const { pick, state, down, up } = setup()
    down(A, 300)
    up()
    pick.onClick()
    expect(state.removed).toEqual([A])
  })

  it('hover names the nearest line at each point', () => {
    const { pick, state } = setup()
    pick.onMove(A, at(101.8))
    expect(state.hover).toBe(B)
    pick.onMove(A, at(99))
    expect(state.hover).toBe(A)
  })

  it('leaving the layer clears the hover', () => {
    const { pick, state } = setup()
    pick.onMove(A, at(101))
    pick.onLeave()
    expect(state.hover).toBeNull()
  })

  // A hit element stands in for a line's press area: it contains itself only.
  const area = () => {
    const a = {}
    a.contains = (t) => t === a
    return a
  }
  const click = (hit, o = {}) => ({ pointerId: 1, button: 0, currentTarget: hit, ...o })

  describe('a kept line is removed only by its own press click', () => {
    it('a release off the pressed line inside the slop keeps nothing: the hover follows the pointer and a layer click removes nothing', () => {
      const { pick, state, down, move, up } = setup()
      const hit = area()
      down(A, 100, 50, hit)
      expect(move(101.5)).toBeNull()
      up(101.5, 50, {}) // released beside the press area
      pick.onMove(B, at(102))
      expect(state.hover).toBe(B)
      pick.onMove(A, at(99))
      expect(state.hover).toBe(A)
      pick.onClick(click({}))
      expect(state.removed).toEqual([])
    })

    it('a release on the pressed hit element keeps the line for its click', () => {
      const { pick, state, down, up } = setup()
      const hit = area()
      down(A, 100, 50, hit)
      up(100, 50, hit)
      pick.onClick(click(hit))
      expect(state.removed).toEqual([A])
    })

    it('a non-primary press, then a left click on another line, removes nothing', () => {
      const { pick, state, wire, down, up } = setup()
      const hit = area()
      down(A, 100, 50, hit)
      up(100, 50, hit)
      wire.reset() // the other button's pointerdown
      pick.onClick(click(area()))
      expect(state.removed).toEqual([])
    })

    it('a second pointer press drops the kept line', () => {
      const { pick, state, wire, down, up } = setup()
      const hit = area()
      down(A, 100, 50, hit)
      up(100, 50, hit)
      wire.reset() // a second pointer went down during a tile drag or a pan
      pick.onClick(click(hit))
      expect(state.removed).toEqual([])
    })

    it('a click from another pointer, another button, or another line removes nothing and drops the line', () => {
      for (const make of [(h) => click(h, { pointerId: 2 }), (h) => click(h, { button: 1 }), () => click(area())]) {
        const { pick, state, down, up } = setup()
        const hit = area()
        down(A, 100, 50, hit)
        up(100, 50, hit)
        pick.onClick(make(hit))
        pick.onClick(click(hit))
        expect(state.removed).toEqual([])
      }
    })
  })
})
