import { describe, it, expect } from 'vitest'
import { createWirePress, WIRE_PAN_SLOP } from '@/composables/useWirePress'

const ev = (o = {}) => ({ pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 100, clientY: 100, ...o })
const far = (o = {}) => ev({ clientX: 100 + WIRE_PAN_SLOP + 20, clientY: 100, ...o })

describe('createWirePress', () => {
  it('a press that stays inside the slop is still a click', () => {
    const w = createWirePress()
    w.begin(ev())
    expect(w.move(ev({ clientX: 101, clientY: 102 }))).toBeNull()
    expect(w.pending()).toBe(true)
    expect(w.swallowClick()).toBe(false)
  })

  it('a press that travels hands back the pan origin once and swallows its click', () => {
    const w = createWirePress()
    w.begin(ev())
    expect(w.move(far())).toEqual({ pointerId: 1, clientX: 100, clientY: 100 })
    expect(w.pending()).toBe(false)
    expect(w.move(far({ clientX: 300 }))).toBeNull()
    expect(w.swallowClick()).toBe(true)
    expect(w.swallowClick()).toBe(false)
  })

  it('reset forgets that the last press panned', () => {
    const w = createWirePress()
    w.begin(ev())
    w.move(far())
    w.reset()
    expect(w.swallowClick()).toBe(false)
  })

  it('does not pan on a move while a pan is already running', () => {
    const w = createWirePress()
    w.begin(ev())
    expect(w.move(far(), true)).toBeNull()
    expect(w.pending()).toBe(true)
  })

  const cleared = {
    'a release the canvas never sees (window pointerup)': (w) => w.end(ev()),
    'a pointercancel': (w) => w.end(ev({ pointerType: 'touch' })),
    'lost pointer capture': (w) => w.end(ev()),
    'the window losing focus': (w) => w.end(),
  }
  for (const [name, clear] of Object.entries(cleared)) {
    it(`${name} clears the press, so the next move does not pan`, () => {
      const w = createWirePress()
      w.begin(ev())
      clear(w)
      expect(w.pending()).toBe(false)
      expect(w.move(far())).toBeNull()
      expect(w.swallowClick()).toBe(false)
    })
  }

  it('a mouse move with no button held clears the press', () => {
    const w = createWirePress()
    w.begin(ev())
    expect(w.move(far({ buttons: 0 }))).toBeNull()
    expect(w.pending()).toBe(false)
    expect(w.move(far({ buttons: 0, clientX: 400 }))).toBeNull()
  })

  it('a touch move that reports no buttons does not clear a touch press', () => {
    const w = createWirePress()
    w.begin(ev({ pointerType: 'touch', buttons: 0 }))
    expect(w.move(far({ pointerType: 'touch', buttons: 0 }))).not.toBeNull()
  })

  it('another pointer ending or moving leaves the press alone', () => {
    const w = createWirePress()
    w.begin(ev())
    w.end(ev({ pointerId: 2 }))
    expect(w.pending()).toBe(true)
    expect(w.move(far({ pointerId: 2 }))).toBeNull()
    expect(w.pending()).toBe(true)
  })
})

describe('createWirePress click point', () => {
  it('uses the fractional press point when the click belongs to that press', () => {
    const w = createWirePress()
    w.begin(ev({ clientX: 101.6, clientY: 50.4 }))
    expect(w.clickPoint({ clientX: 101, clientY: 50 })).toEqual({ x: 101.6, y: 50.4 })
  })

  it('uses the click point when there was no press, or it is another press', () => {
    const w = createWirePress()
    expect(w.clickPoint({ clientX: 101, clientY: 50 })).toEqual({ x: 101, y: 50 })
    w.begin(ev({ clientX: 300.5, clientY: 50.5 }))
    expect(w.clickPoint({ clientX: 101, clientY: 50 })).toEqual({ x: 101, y: 50 })
  })

  it('forgets the press point once used, on a pan, and on a new canvas press', () => {
    const w = createWirePress()
    w.begin(ev({ clientX: 10.5, clientY: 10.5 }))
    w.clickPoint({ clientX: 10, clientY: 10 })
    expect(w.clickPoint({ clientX: 10, clientY: 10 })).toEqual({ x: 10, y: 10 })
    w.begin(ev({ clientX: 10.5, clientY: 10.5 }))
    w.reset()
    expect(w.clickPoint({ clientX: 10, clientY: 10 })).toEqual({ x: 10, y: 10 })
    w.begin(ev({ clientX: 10.5, clientY: 10.5 }))
    w.move(ev({ clientX: 10.5 + WIRE_PAN_SLOP + 20, clientY: 10.5 }))
    expect(w.clickPoint({ clientX: 10, clientY: 10 })).toEqual({ x: 10, y: 10 })
  })
})
