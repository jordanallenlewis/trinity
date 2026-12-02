/**
 * A press on a reporting line is a click (remove) until the pointer travels;
 * only then it becomes a canvas pan. This holds that pending press so every way
 * it can end without a click (a release the canvas never sees, a cancelled
 * touch, lost pointer capture, the window losing focus, a mouse move that
 * reports no button) clears it, and the next bare move cannot start a pan.
 *
 * The press also carries the line it landed on, picked once at the press, so
 * the click removes exactly the line the hover chip named when it went down.
 * That line is kept only for the press's own click (same pointer, primary
 * button, the same hit element); anything else drops it.
 */
export const WIRE_PAN_SLOP = 4

export function createWirePress(slop = WIRE_PAN_SLOP) {
  let press = null
  let panned = false
  let line = null // the line the last press landed on, picked at the press
  let owner = null // who may click it away: the press's pointer and hit element

  return {
    /** Is a line press waiting to become a click or a pan? */
    pending: () => press !== null,
    /** Any canvas press: forget that the last one turned into a pan. */
    reset() {
      panned = false
      line = null
    },
    /** The press landed on `picked` (the line it names) through the hit element `hit`. */
    begin(e, picked, hit = null) {
      press = { id: e.pointerId, x: e.clientX, y: e.clientY }
      line = picked ?? null
      owner = { id: e.pointerId, hit }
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
     * event), or the window lost focus (no event: every press ends). A
     * release on the pressed line's own hit element keeps the pressed line for
     * the click that follows it; every other end drops it, so that click
     * removes nothing and the hover is free to follow the pointer.
     */
    end(e) {
      if (e && e.pointerId !== press?.id) return
      press = null
      if (!e || e.type !== 'pointerup') line = null
      else if (owner?.hit && !owner.hit.contains?.(e.target)) line = null
    },
    /**
     * The click on a line: the pressed line, once, and only for the press's own
     * click (its pointer, the primary button, the pressed hit element, which
     * is where the click event is handled). Any other click drops the line and
     * gets null. Without a click event there is nothing to check against.
     */
    takeClick(ev) {
      const l = line
      line = null
      if (!l || !ev) return l
      if (ev.pointerId !== undefined && ev.pointerId !== owner?.id) return null
      if (ev.button !== undefined && ev.button !== 0) return null
      if (owner?.hit && ev.currentTarget !== owner.hit) return null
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
