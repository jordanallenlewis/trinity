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

describe('createWirePress pressed line', () => {
  const up = (o = {}) => ev({ type: 'pointerup', ...o })
  const L = { id: 'a→m' }

  it('hands back the line the press named, once, after a release', () => {
    const w = createWirePress()
    w.begin(ev(), L)
    expect(w.pressedLine()).toBe(L)
    w.end(up())
    expect(w.pressedLine()).toBe(L)
    expect(w.takeClick()).toBe(L)
    expect(w.takeClick()).toBeNull()
  })

  it('a press with no line, and a click with no press, name nothing', () => {
    const w = createWirePress()
    expect(w.takeClick()).toBeNull()
    w.begin(ev())
    expect(w.pressedLine()).toBeNull()
    expect(w.takeClick()).toBeNull()
  })

  it('keeps the line through a move inside the slop', () => {
    const w = createWirePress()
    w.begin(ev(), L)
    w.move(ev({ clientX: 101.5 }))
    expect(w.pressedLine()).toBe(L)
  })

  const cleared = {
    'a pan': (w) => w.move(far()),
    'a reset (the next canvas press)': (w) => w.reset(),
    'a cancelled touch': (w) => w.end(ev({ type: 'pointercancel', pointerType: 'touch' })),
    'lost pointer capture': (w) => w.end(ev({ type: 'lostpointercapture' })),
    'the window losing focus': (w) => w.end(),
    'a mouse move with no button held': (w) => w.move(ev({ buttons: 0 })),
  }
  for (const [name, clear] of Object.entries(cleared)) {
    it(`${name} clears the pressed line`, () => {
      const w = createWirePress()
      w.begin(ev(), L)
      clear(w)
      expect(w.pressedLine()).toBeNull()
      expect(w.takeClick()).toBeNull()
    })
  }

  it('another pointer ending leaves the pressed line alone', () => {
    const w = createWirePress()
    w.begin(ev(), L)
    w.end(ev({ pointerId: 2, type: 'pointercancel' }))
    expect(w.pressedLine()).toBe(L)
  })
})

describe('createWirePress kept line ownership', () => {
  const up = (o = {}) => ev({ type: 'pointerup', ...o })
  const L = { id: 'a→m' }
  const hit = () => {
    const h = {}
    h.contains = (t) => t === h
    return h
  }

  it('a release off the hit element drops the line at once', () => {
    const w = createWirePress()
    const h = hit()
    w.begin(ev(), L, h)
    w.end(up({ target: {} }))
    expect(w.pressedLine()).toBeNull()
  })

  it('a release on the hit element keeps the line', () => {
    const w = createWirePress()
    const h = hit()
    w.begin(ev(), L, h)
    w.end(up({ target: h }))
    expect(w.pressedLine()).toBe(L)
  })

  it('takeClick gives the line only to its own click, and drops it otherwise', () => {
    const h = hit()
    const own = { pointerId: 1, button: 0, currentTarget: h }
    const cases = [{ ...own, pointerId: 2 }, { ...own, button: 2 }, { ...own, currentTarget: hit() }]
    for (const c of cases) {
      const w = createWirePress()
      w.begin(ev(), L, h)
      w.end(up({ target: h }))
      expect(w.takeClick(c)).toBeNull()
      expect(w.takeClick(own)).toBeNull()
    }
    const w = createWirePress()
    w.begin(ev(), L, h)
    w.end(up({ target: h }))
    expect(w.takeClick(own)).toBe(L)
  })

  it('reset drops a kept line', () => {
    const w = createWirePress()
    const h = hit()
    w.begin(ev(), L, h)
    w.end(up({ target: h }))
    w.reset()
    expect(w.takeClick({ pointerId: 1, button: 0, currentTarget: h })).toBeNull()
  })
})
