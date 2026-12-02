import { nearestEdgeAt } from '@/utils/gridOrg'

/**
 * Which reporting line is under the pointer. The hover chip and highlight and
 * the click that removes a line all resolve the line here, so they cannot name
 * different lines. Packed lanes sit closer together than a press stroke is
 * wide, so the path the browser reports can be a neighbour's: the line whose
 * drawn path is nearest the point wins, and the reported path is only the
 * fallback when no routed line is in reach. The press picks once, at its own
 * fractional point (a click's point is a whole pixel), and the click removes
 * that line: a click with no pressed line removes nothing.
 */
export function createWirePick({ edges, reach, setHover, clearHover, remove, swallowClick, pressedLine, takeClick }) {
  function pick(reported, ev) {
    const m = ev?.currentTarget?.getScreenCTM?.()?.inverse?.()
    const list = edges()
    if (!m || !list) return reported
    const p = {
      x: m.a * ev.clientX + m.c * ev.clientY + m.e,
      y: m.b * ev.clientX + m.d * ev.clientY + m.f,
    }
    return nearestEdgeAt(list, p, reach) || reported
  }
  return {
    pick,
    /** A press landed on a line: pick it once, name it at once, and return it. */
    press(reported, ev) {
      const line = pick(reported, ev)
      if (line) setHover(line)
      return line
    },
    onMove: (reported, ev) => setHover(pressedLine() || pick(reported, ev)),
    onLeave: () => clearHover(),
    /**
     * The click removes exactly the line its own press named, and nothing
     * else: a click that is not that press's click removes nothing.
     */
    onClick(ev) {
      if (swallowClick()) return
      const line = takeClick(ev)
      if (line) remove(line)
    },
  }
}
