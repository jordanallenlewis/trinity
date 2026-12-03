// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { ref } from 'vue'
import { setActivePinia, createPinia } from 'pinia'
import { useOrgOverlay } from '@/composables/useOrgOverlay'
import { useNetworkStore } from '@/stores/network'

/**
 * The two connect ports end in one write. Top port ("Reports to…"): the drag
 * source is the report. Bottom port ("Add a report…"): the drag source is the
 * manager. Either way the report's row gets `reports-to-<manager>`.
 */
function setup() {
  setActivePinia(createPinia())
  const net = useNetworkStore()
  const addReportsTo = vi.spyOn(net, 'addReportsTo').mockImplementation(async (r, m) => ({
    previous: [],
    next: [`reports-to-${m}`],
  }))
  const agents = ref([{ name: 'boss', tags: [] }, { name: 'rep', tags: [] }])
  const layout = ref({ boss: { c: 0, r: 0 }, rep: { c: 0, r: 1 } })
  const org = useOrgOverlay({
    agents,
    layout,
    canvasEl: ref(null),
    vz: ref(1),
    vtx: ref(0),
    vty: ref(0),
    draggingName: ref(null),
    fitView: null,
  })
  return { org, addReportsTo }
}

describe('keyboard connect (same write as the pointer drag)', () => {
  let ctx
  beforeEach(() => {
    ctx = setup()
  })

  it('top port armed on the report: picking the manager writes reports-to on the source', async () => {
    ctx.org.armConnect('rep', 'reports-to')
    expect(ctx.org.keyConnectHint.value).toContain('rep reports to')
    expect(await ctx.org.pickConnect('boss')).toBe(true)
    expect(ctx.addReportsTo).toHaveBeenCalledWith('rep', 'boss')
    expect(ctx.org.keyConnect.value).toBe(null)
  })

  it('bottom port armed on the manager: picking the report writes reports-to on the target', async () => {
    ctx.org.armConnect('boss', 'add-report')
    await ctx.org.pickConnect('rep')
    expect(ctx.addReportsTo).toHaveBeenCalledWith('rep', 'boss')
  })

  it('self and info tiles are not valid picks: nothing is written and it stays armed', async () => {
    ctx.org.armConnect('rep', 'reports-to')
    expect(await ctx.org.pickConnect('rep')).toBe(true)
    expect(await ctx.org.pickConnect('widget:fleet-summary')).toBe(true)
    expect(ctx.addReportsTo).not.toHaveBeenCalled()
    expect(ctx.org.keyConnect.value).not.toBe(null)
  })

  it('arming the same port again, or Escape, cancels; nothing armed means no pick', async () => {
    ctx.org.armConnect('rep', 'reports-to')
    ctx.org.armConnect('rep', 'reports-to')
    expect(ctx.org.keyConnect.value).toBe(null)
    expect(await ctx.org.pickConnect('boss')).toBe(false)
    ctx.org.armConnect('rep', 'reports-to')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(ctx.org.keyConnect.value).toBe(null)
    expect(ctx.addReportsTo).not.toHaveBeenCalled()
  })

  it('a link that already exists says so instead of claiming a new one', async () => {
    const same = ['reports-to-boss']
    ctx.addReportsTo.mockResolvedValue({ previous: same, next: same })
    ctx.org.armConnect('rep', 'reports-to')
    await ctx.org.pickConnect('boss')
    expect(ctx.org.orgToast.value.message).toBe('rep already reports to boss')
    expect(ctx.org.orgToast.value.undo).toBe(null)
  })

  it('a successful link toasts "report now reports to manager" with Undo', async () => {
    ctx.org.armConnect('boss', 'add-report')
    await ctx.org.pickConnect('rep')
    expect(ctx.org.orgToast.value.message).toBe('rep now reports to boss')
    expect(typeof ctx.org.orgToast.value.undo).toBe('function')
  })
})
