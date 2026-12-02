import { nearestEdgeAt } from '@/utils/gridOrg'

/**
 * Which reporting line is under the pointer. The hover chip and highlight and
 * the click that removes a line all resolve the line here, so they cannot name
 * different lines. Packed lanes sit closer together than a press stroke is
 * wide, so the path the browser reports can be a neighbour's: the line whose
 * drawn path is nearest the point wins, and the reported path is only the
 * fallback when no routed line is in reach.
 */
export function createWirePick({ edges, reach, setHover, clearHover, remove, swallowClick, clickPoint }) {
  function pick(reported, ev, at = ev) {
    const m = ev?.currentTarget?.getScreenCTM?.()?.inverse?.()
    const list = edges()
    if (!m || !list) return reported
    const p = {
      x: m.a * at.clientX + m.c * at.clientY + m.e,
      y: m.b * at.clientX + m.d * at.clientY + m.f,
    }
    return nearestEdgeAt(list, p, reach) || reported
  }
  return {
    pick,
    onMove: (reported, ev) => setHover(pick(reported, ev)),
    onLeave: () => clearHover(),
    onClick(reported, ev) {
      if (swallowClick()) return
      const q = clickPoint ? clickPoint(ev) : ev
      remove(pick(reported, ev, { clientX: q.x ?? q.clientX, clientY: q.y ?? q.clientY }))
    },
  }
}
