// @vitest-environment jsdom
/**
 * Window-level gestures of the org overlay: a connect draft and a department
 * block move end when the release is never seen, and a connect is resolved from
 * where the button was released. Keep arranged turns off on a block move.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { ref, reactive } from 'vue'

const auth = reactive({ authHeader: { Authorization: 'Bearer jwt' }, user: { role: 'user' }, principalId: 'alice' })
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }))
vi.mock('@/stores/executions', () => ({
  useExecutionsStore: () => ({ fetchAgentAnalytics: vi.fn(), analyticsCache: {} }),
}))
vi.mock('@/stores/subscriptions', () => ({
  useSubscriptionsStore: () => ({ fetchPressureData: vi.fn() }),
}))
const net = { addReportsTo: vi.fn(), setAgentTags: vi.fn() }
vi.mock('@/stores/network', () => ({ useNetworkStore: () => net }))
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
import { CELL_W, GAP_X } from '@/utils/gridLayout'

const mk = (name, ...extra) => ({ name, tags: ['dept-eng', ...extra], status: 'stopped' })
const FLEET = [mk('boss'), mk('a', 'reports-to-boss'), mk('b', 'reports-to-boss'), mk('c', 'reports-to-a')]

const ptr = (type, o = {}) =>
  Object.assign(new Event(type, { bubbles: true }), {
    pointerId: 1, pointerType: 'mouse', buttons: 1, button: 0, clientX: 0, clientY: 0, ...o,
  })
const flush = () => vi.advanceTimersByTime(5)

function setup() {
  const store = useFleetGridStore()
  const agents = ref(FLEET)
  store.syncLayout(FLEET.map((a) => a.name))
  const o = useOrgOverlay({
    agents,
    layout: { get value() { return store.layout } },
    canvasEl: ref(document.createElement('div')),
    vz: ref(1), vtx: ref(0), vty: ref(0),
    draggingName: ref(null),
    fitView: null,
  })
  return { store, o }
}

/** Make document.elementFromPoint answer with a tile of this name (or nothing). */
function hover(name) {
  document.elementFromPoint = () => {
    if (!name) return null
    const el = document.createElement('div')
    el.className = 'gv-tile'
    el.dataset.agent = name
    return el
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  vi.useFakeTimers()
  axios.get.mockReset()
  axios.get.mockResolvedValue({ data: { preferences: {} }, headers: {} })
  axios.put.mockReset()
  axios.put.mockResolvedValue({ data: { updated_at: 't' } })
  net.addReportsTo.mockReset()
  net.addReportsTo.mockResolvedValue({ previous: [], next: ['reports-to-boss'] })
  vi.stubGlobal('requestAnimationFrame', (f) => setTimeout(f, 0))
  vi.stubGlobal('cancelAnimationFrame', (h) => clearTimeout(h))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a release the page never sees', () => {
  it('a mouse move with no button held cancels the connect draft; the next click writes nothing', async () => {
    const { o } = setup()
    hover('boss')
    o.startConnect('c', ptr('pointerdown'), 'reports-to')
    window.dispatchEvent(ptr('pointermove', { clientX: 5, clientY: 5 }))
    flush()
    expect(o.connectTarget.value).toBe('boss')
    window.dispatchEvent(ptr('pointermove', { buttons: 0, clientX: 9, clientY: 9 }))
    flush()
    expect(o.connecting.value).toBe(null)
    window.dispatchEvent(ptr('pointerup'))
    await vi.runAllTimersAsync()
    expect(net.addReportsTo).not.toHaveBeenCalled()
  })

  it('a mouse move with no button held cancels a department block move; the next click moves nothing', () => {
    const { store, o } = setup()
    const before = JSON.parse(JSON.stringify(store.layout))
    o.startZoneDrag({ dept: 'eng' }, ptr('pointerdown'))
    window.dispatchEvent(ptr('pointermove', { clientX: CELL_W + GAP_X }))
    flush()
    expect(o.zoneDrag.value.dc).toBe(1)
    window.dispatchEvent(ptr('pointermove', { buttons: 0, clientX: CELL_W + GAP_X }))
    flush()
    expect(o.zoneDrag.value).toBe(null)
    window.dispatchEvent(ptr('pointerup'))
    expect(JSON.parse(JSON.stringify(store.layout))).toEqual(before)
  })

  it('a touch move reports no buttons and still steers', () => {
    const { o } = setup()
    o.startZoneDrag({ dept: 'eng' }, ptr('pointerdown', { pointerType: 'touch' }))
    window.dispatchEvent(ptr('pointermove', { pointerType: 'touch', buttons: 0, clientX: CELL_W + GAP_X }))
    flush()
    expect(o.zoneDrag.value.dc).toBe(1)
    window.dispatchEvent(ptr('pointercancel'))
  })
})

describe('connect drop target', () => {
  it('a release after leaving the last hovered tile writes nothing', async () => {
    const { o } = setup()
    hover('boss')
    o.startConnect('c', ptr('pointerdown'), 'reports-to')
    window.dispatchEvent(ptr('pointermove', { clientX: 5, clientY: 5 }))
    flush()
    expect(o.connectTarget.value).toBe('boss')
    hover(null)
    window.dispatchEvent(ptr('pointerup', { buttons: 0, clientX: 400, clientY: 400 }))
    await vi.runAllTimersAsync()
    expect(net.addReportsTo).not.toHaveBeenCalled()
  })

  it('a release over a tile writes to that tile, not the one hovered before', async () => {
    const { o } = setup()
    hover('boss')
    o.startConnect('c', ptr('pointerdown'), 'reports-to')
    window.dispatchEvent(ptr('pointermove', { clientX: 5, clientY: 5 }))
    flush()
    hover('b')
    window.dispatchEvent(ptr('pointerup', { buttons: 0, clientX: 9, clientY: 9 }))
    await vi.runAllTimersAsync()
    expect(net.addReportsTo).toHaveBeenCalledWith('c', 'b')
  })
})

describe('department block move with Keep arranged on', () => {
  it('turns Keep arranged off with a toast, and Undo puts the block and the switch back', async () => {
    const { store, o } = setup()
    o.arrangeOrgNow()
    o.toggleKeepArranged()
    expect(o.keepArranged.value).toBe(true)
    const before = JSON.parse(JSON.stringify(store.layout))
    o.startZoneDrag({ dept: 'eng' }, ptr('pointerdown'))
    window.dispatchEvent(ptr('pointermove', { clientX: 0, clientY: 0 }))
    window.dispatchEvent(ptr('pointermove', { clientX: 3 * (CELL_W + GAP_X), clientY: 0 }))
    flush()
    window.dispatchEvent(ptr('pointerup', { buttons: 0 }))
    expect(JSON.parse(JSON.stringify(store.layout))).not.toEqual(before)
    expect(o.keepArranged.value).toBe(false)
    expect(o.orgToast.value.message).toMatch(/Keep arranged turned off/)
    await o.undoToast()
    expect(JSON.parse(JSON.stringify(store.layout))).toEqual(before)
    expect(o.keepArranged.value).toBe(true)
  })
})
