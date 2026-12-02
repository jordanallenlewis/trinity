/**
 * A press on a reporting line is a click (remove) until the pointer travels;
 * only then it becomes a canvas pan. This holds that pending press so every way
 * it can end without a click (a release the canvas never sees, a cancelled
 * touch, lost pointer capture, the window losing focus, a mouse move that
 * reports no button) clears it, and the next bare move cannot start a pan.
 */
export const WIRE_PAN_SLOP = 4

export function createWirePress(slop = WIRE_PAN_SLOP) {
  let press = null
  let panned = false
  let down = null // where the last press on a line landed, fractional

  return {
    /** Is a line press waiting to become a click or a pan? */
    pending: () => press !== null,
    /** Any canvas press: forget that the last one turned into a pan. */
    reset() {
      panned = false
      down = null
    },
    /** The press landed on a line. */
    begin(e) {
      press = { id: e.pointerId, x: e.clientX, y: e.clientY }
      down = { x: e.clientX, y: e.clientY }
    },
    /**
     * A pointer move. Returns the pan origin once the press has travelled past
     * the slop (the caller starts the pan there), otherwise null.
     */
    move(e, isPanning = false) {
      if (press && e.pointerType === 'mouse' && e.buttons === 0) press = null
      if (press && e.pointerId === press.id && !isPanning) {
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < slop) return null
        const origin = { pointerId: e.pointerId, clientX: press.x, clientY: press.y }
        press = null
        down = null
        panned = true
        return origin
      }
      return null
    },
    /**
     * The pointer was released or cancelled, capture was lost (e is that
     * event), or the window lost focus (no event: every press ends).
     */
    end(e) {
      if (!e || e.pointerId === press?.id) press = null
    },
    /**
     * The point to pick the line at for a click: where its press landed (a
     * pointer event carries fractional coordinates; a click's are whole
     * pixels), when the click belongs to that press (within a pixel of it),
     * otherwise the click's own point.
     */
    clickPoint(e) {
      const d = down
      down = null
      if (d && Math.abs(e.clientX - d.x) < 1 && Math.abs(e.clientY - d.y) < 1) return d
      return { x: e.clientX, y: e.clientY }
    },
    /** The line's own click: true when it is the tail of a pan and must be ignored. */
    swallowClick() {
      if (!panned) return false
      panned = false
      return true
    },
  }
}
