// @vitest-environment jsdom
/**
 * Determinity brand on the Workspace's own screens (determinity:brand).
 * MOUNTED: the sign-in card and the "add an email" card each show the
 * Determinity name and carry the Powered by Trinity credit.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { shallowMount, flushPromises } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'

vi.hoisted(() => {
  window.matchMedia = window.matchMedia || ((q) => ({
    matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }))
})

vi.mock('axios', () => {
  const mk = () => ({
    get: vi.fn(async () => ({ data: {} })), post: vi.fn(async () => ({ data: {} })), put: vi.fn(), delete: vi.fn(),
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    defaults: { headers: { common: {} } },
  })
  return {
    default: Object.assign(
      { get: vi.fn(async () => ({ data: {} })), post: vi.fn(async () => ({ data: {} })), put: vi.fn(), delete: vi.fn(), create: mk },
      { interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
        defaults: { headers: { common: {} } } },
    ),
  }
})

import { BRAND } from '@/brand/brand'
import { useAuthStore } from '@/stores/auth'
import { useClientPortalStore } from '@/stores/clientPortal'
import Portal from '@/views/Portal.vue'

globalThis.ResizeObserver = globalThis.ResizeObserver || class { observe() {} unobserve() {} disconnect() {} }

const Blank = { template: '<div />' }
let wrapper

async function boot(prepare) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: Blank }] })
  await router.push('/workspace')
  await router.isReady()
  prepare?.(useClientPortalStore())
  wrapper = shallowMount(Portal, {
    global: { plugins: [router], stubs: { PoweredByTrinity: false, PortalBrand: false } },
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  setActivePinia(createPinia())
})
afterEach(() => { wrapper?.unmount(); wrapper = null })

function expectCredit(w) {
  const link = w.find('[data-testid="powered-by-trinity"]')
  expect(link.exists()).toBe(true)
  expect(link.text()).toBe('Powered by Trinity')
  expect(link.attributes('href')).toBe('https://github.com/abilityai/trinity')
}

describe('the Workspace sign-in card', () => {
  it('shows the Determinity name and carries the credit', async () => {
    const w = await boot()
    expect(w.text()).toContain('Sign in to your agents')
    expect(w.text()).toContain(BRAND.name)
    expectCredit(w)
  })
})

describe('the Workspace "add an email" card', () => {
  it('names the Determinity account and carries the credit', async () => {
    const auth = useAuthStore()
    auth.isAuthenticated = true
    auth.token = 'jwt'
    const w = await boot((store) => {
      store.fetchRoster = vi.fn(async () => {})
      store.accountHasNoEmail = true
    })
    expect(w.find('[data-testid="workspace-account-has-no-email"]').exists()).toBe(true)
    expect(w.text()).toContain(`Your ${BRAND.name} account has no email address`)
    expectCredit(w)
  })
})
