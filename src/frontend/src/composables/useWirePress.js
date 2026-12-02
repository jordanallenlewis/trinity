/**
 * A press on a reporting line is a click (remove) until the pointer travels;
 * only then it becomes a canvas pan. This holds that pending press so every way
 * it can end without a click (a release the canvas never sees, a cancelled
 * touch, lost pointer capture, the window losing focus, a mouse move that
 * reports no button) clears it, and the next bare move cannot start a pan.
 *
 * The press also carries the line it landed on, picked once at the press, so
 * the click removes exactly the line the hover chip named when it went down.
 */
export const WIRE_PAN_SLOP = 4

export function createWirePress(slop = WIRE_PAN_SLOP) {
  let press = null
  let panned = false
  let line = null // the line the last press landed on, picked at the press

  return {
    /** Is a line press waiting to become a click or a pan? */
    pending: () => press !== null,
    /** Any canvas press: forget that the last one turned into a pan. */
    reset() {
      panned = false
      line = null
    },
    /** The press landed on `picked`, the line it names. */
    begin(e, picked) {
      press = { id: e.pointerId, x: e.clientX, y: e.clientY }
      line = picked ?? null
    },
    /** The line the current press named, or null when it was cleared or never had one. */
    pressedLine: () => line,
    /**
     * A pointer move. Returns the pan origin once the press has travelled past
     * the slop (the caller starts the pan there), otherwise null.
     */
    move(e, isPanning = false) {
      if (press && e.pointerType === 'mouse' && e.buttons === 0) {
        press = null
        line = null
      }
      if (press && e.pointerId === press.id && !isPanning) {
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < slop) return null
        const origin = { pointerId: e.pointerId, clientX: press.x, clientY: press.y }
        press = null
        line = null
        panned = true
        return origin
      }
      return null
    },
    /**
     * The pointer was released or cancelled, capture was lost (e is that
     * event), or the window lost focus (no event: every press ends). A plain
     * release keeps the pressed line for the click that follows it; every
     * other end drops it, so that click removes nothing.
     */
    end(e) {
      if (e && e.pointerId !== press?.id) return
      press = null
      if (!e || e.type !== 'pointerup') line = null
    },
    /** The click on the line: the pressed line, once; null when there is none. */
    takeClick() {
      const l = line
      line = null
      return l
    },
    /** The line's own click: true when it is the tail of a pan and must be ignored. */
    swallowClick() {
      if (!panned) return false
      panned = false
      return true
    },
  }
}
