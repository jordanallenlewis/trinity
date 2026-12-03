/**
 * Arrange: Org chart, store + overlay contract: the two prefs are written only
 * when on, classic arranges clear them, and one Undo puts the layout, the line
 * style and the Keep arranged state back together.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { ref, reactive, nextTick } from 'vue'

vi.hoisted(() => {
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  }
})

const auth = reactive({ authHeader: { Authorization: 'Bearer jwt' }, user: { role: 'user' }, principalId: 'alice' })
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }))
vi.mock('@/stores/executions', () => ({
  useExecutionsStore: () => ({ fetchAgentAnalytics: vi.fn(), analyticsCache: {} }),
}))
vi.mock('@/stores/subscriptions', () => ({
  useSubscriptionsStore: () => ({ fetchPressureData: vi.fn() }),
}))
vi.mock('@/stores/network', () => ({ useNetworkStore: () => ({}) }))
vi.mock('axios', () => {
  const inst = {
    get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(),
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    defaults: { headers: { common: {} } },
  }
  return { default: Object.assign(inst, { create: () => inst }) }
})

import axios from 'axios'
import { useFleetGridStore } from '@/stores/fleetGrid'
import { useOrgOverlay } from '@/composables/useOrgOverlay'
import { normalizeOrgPrefs } from '@/utils/gridOrg'
import { agent } from './helpers/orgFleets'

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  vi.useFakeTimers()
  axios.get.mockReset()
  axios.get.mockResolvedValue({ data: { preferences: {} }, headers: {} })
  axios.put.mockReset()
  axios.put.mockResolvedValue({ data: { updated_at: 't' } })
  axios.delete.mockResolvedValue({ data: { deleted: true } })
  vi.stubGlobal('requestAnimationFrame', (f) => setTimeout(f, 0))
  vi.stubGlobal('cancelAnimationFrame', (h) => clearTimeout(h))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('normalizeOrgPrefs: orgLayout and keepArranged', () => {
  it('are written only when true, so older records stay byte-identical', () => {
    expect(normalizeOrgPrefs({ zones: true, lines: true })).toEqual({ zones: true, lines: true })
    expect(normalizeOrgPrefs({ orgLayout: false, keepArranged: false })).toEqual({ zones: true, lines: true })
    expect(normalizeOrgPrefs({ orgLayout: true })).toEqual({ zones: true, lines: true, orgLayout: true })
    expect(normalizeOrgPrefs({ orgLayout: true, keepArranged: true })).toEqual({
      zones: true, lines: true, orgLayout: true, keepArranged: true,
    })
    expect(normalizeOrgPrefs({ keepArranged: true })).toEqual({ zones: true, lines: true })
    expect(normalizeOrgPrefs({ orgLayout: 'yes' })).toEqual({ zones: true, lines: true })
  })
})

function setup(agentList) {
  const store = useFleetGridStore()
  const agents = ref(agentList)
  store.syncLayout(agentList.map((a) => a.name))
  const layout = ref(store.layout)
  const fitView = vi.fn()
  const o = useOrgOverlay({
    agents,
    layout: { get value() { return store.layout } },
    canvasEl: ref(null), vz: ref(1), vtx: ref(0), vty: ref(0),
    draggingName: ref(null),
    fitView,
  })
  return { store, agents, o, layout }
}

const FLEET = [agent('boss'), agent('a', 'boss'), agent('b', 'boss'), agent('x', 'y'), agent('y', 'x')]

describe('arrangeOrgNow', () => {
  it('arranges, sets Straight and the org flag, and names the loop in the toast', () => {
    const { store, o } = setup(FLEET)
    o.arrangeOrgNow()
    expect(store.layout.a.r).toBe(store.layout.boss.r + 1)
    expect(store.orgPrefs.lineStyle).toBe('straight')
    expect(store.orgPrefs.orgLayout).toBe(true)
    expect(o.orgToast.value.message).toBe('Arranged as an org chart — 2 agents in a reporting loop')
  })

  it('one Undo restores layout, line style and Keep arranged together', async () => {
    const { store, o } = setup(FLEET)
    store.setLineStyle('direct')
    const layoutBefore = JSON.parse(JSON.stringify(store.layout))
    const prefsBefore = JSON.parse(JSON.stringify(store.orgPrefs))
    o.arrangeOrgNow()
    expect(store.orgPrefs.lineStyle).toBe('straight')
    await o.undoToast()
    expect(JSON.parse(JSON.stringify(store.layout))).toEqual(layoutBefore)
    expect(store.orgPrefs).toEqual(prefsBefore)
    expect(store.orgPrefs.lineStyle).toBe('direct')
    expect(o.keepArranged.value).toBe(false)
  })

  it('Undo also restores Keep arranged when it was on before the arrange', async () => {
    const { store, o } = setup(FLEET)
    o.arrangeOrgNow()
    o.toggleKeepArranged()
    const layoutOn = JSON.parse(JSON.stringify(store.layout))
    expect(o.keepArranged.value).toBe(true)
    store.commitBoard({ ...store.layout, boss: { c: 9, r: 9 } }) // drift, switch stays on
    o.arrangeOrgNow()
    await o.undoToast()
    expect(o.keepArranged.value).toBe(true)
    expect(store.layout.boss).toEqual({ c: 9, r: 9 })
    expect(layoutOn.boss).not.toEqual({ c: 9, r: 9 })
  })
})

describe('classic arranges leave the org chart', () => {
  it('Group by dept, Tidy up and Reset clear orgLayout and keepArranged', () => {
    for (const leave of [
      (s, o) => o.arrangeNow(),
      (s) => s.tidy(),
      (s) => s.resetLayout(FLEET.map((a) => a.name)),
    ]) {
      const { store, o } = setup(FLEET)
      o.arrangeOrgNow()
      o.toggleKeepArranged()
      expect(store.orgPrefs.keepArranged).toBe(true)
      leave(store, o)
      expect(store.orgPrefs.orgLayout).toBeUndefined()
      expect(store.orgPrefs.keepArranged).toBeUndefined()
      expect(store.orgPrefs.lineStyle).toBe('straight')
      setActivePinia(createPinia())
      localStorage.clear()
    }
  })

  it('a board that never used the org chart writes no new keys', () => {
    const { store, o } = setup(FLEET)
    o.arrangeNow()
    store.tidy()
    expect(store.orgPrefs).toEqual({ zones: true, lines: true })
  })
})

describe('Keep arranged', () => {
  it('re-arranges when a reports-to tag or the roster changes', async () => {
    const { store, agents, o } = setup([agent('boss'), agent('a'), agent('b')])
    o.arrangeOrgNow()
    o.toggleKeepArranged()
    expect(store.layout.a.r).toBe(store.layout.boss.r) // no lines yet: all loners
    agents.value = [agent('boss'), agent('a', 'boss'), agent('b')]
    await nextTick()
    expect(store.layout.a.r).toBe(store.layout.boss.r + 1)
    agents.value = [...agents.value, agent('c', 'a')]
    await nextTick()
    expect(store.layout.c.r).toBe(store.layout.a.r + 1)
    agents.value = agents.value.filter((x) => x.name !== 'c')
    await nextTick()
    expect(store.layout.c).toBeUndefined()
  })

  it('does nothing while it is off or the roster is empty', async () => {
    const { store, agents, o } = setup([agent('boss'), agent('a')])
    o.arrangeOrgNow()
    const before = JSON.stringify(store.layout)
    agents.value = [agent('boss'), agent('a', 'boss')]
    await nextTick()
    expect(JSON.stringify(store.layout)).toBe(before)
    o.toggleKeepArranged()
    const on = JSON.stringify(store.layout)
    agents.value = []
    await nextTick()
    expect(JSON.stringify(store.layout)).toBe(on)
  })

  it('a hand move turns it off with an Undo that restores tile and switch', async () => {
    const { store, o } = setup(FLEET)
    o.arrangeOrgNow()
    o.toggleKeepArranged()
    const before = { ...store.layout.a }
    o.moveTileManual('a', 20, 20)
    expect(store.layout.a).toEqual({ c: 20, r: 20 })
    expect(o.keepArranged.value).toBe(false)
    expect(o.orgToast.value.message).toMatch(/Keep arranged turned off/)
    await o.undoToast()
    expect(store.layout.a).toEqual(before)
    expect(o.keepArranged.value).toBe(true)
  })

  it('a hand move with it off just moves the tile, no toast', () => {
    const { store, o } = setup(FLEET)
    o.arrangeOrgNow()
    o.dismissToast()
    o.moveTileManual('a', 20, 20)
    expect(store.layout.a).toEqual({ c: 20, r: 20 })
    expect(o.orgToast.value).toBeNull()
  })
})
