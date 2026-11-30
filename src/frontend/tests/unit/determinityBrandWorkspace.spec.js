// @vitest-environment jsdom
/**
 * Determinity brand in the Workspace (determinity:brand): the sidebar footer,
 * the tag card's note and the credit. MOUNTED.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ isAuthenticated: true, authHeader: {}, logout: vi.fn() }),
}))
vi.mock('axios', () => {
  const mk = () => ({
    get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(),
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    defaults: { headers: { common: {} } },
  })
  return {
    default: Object.assign(
      { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), create: mk },
      { interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
        defaults: { headers: { common: {} } } },
    ),
  }
})

import { useClientPortalStore } from '@/stores/clientPortal'
import PortalSidebar from '@/components/portal/PortalSidebar.vue'
import PortalMentionCard from '@/components/portal/PortalMentionCard.vue'
import { BRAND } from '@/brand/brand'

globalThis.ResizeObserver = globalThis.ResizeObserver || class { observe() {} unobserve() {} disconnect() {} }
window.matchMedia = window.matchMedia || ((q) => ({
  matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
}))

let router
let wrapper
beforeEach(async () => {
  setActivePinia(createPinia())
  router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { template: '<div />' } }] })
  await router.push('/workspace')
  await router.isReady()
})
afterEach(() => { wrapper?.unmount(); wrapper = null })

describe('the Workspace sidebar', () => {
  it('says a platform session is signed in to Determinity, and carries the credit', async () => {
    wrapper = mount(PortalSidebar, {
      props: { roster: [], threads: [], clientEmail: 'me@example.com', isPlatformSession: true },
      global: { plugins: [router] },
    })
    await flushPromises()
    expect(wrapper.text()).toContain(`Signed in to ${BRAND.name}`)
    expect(wrapper.text()).not.toContain('Signed in to Trinity')
    const link = wrapper.find('[data-testid="powered-by-trinity"]')
    expect(link.exists()).toBe(true)
    expect(link.text()).toBe('Powered by Trinity')
    expect(link.attributes('href')).toBe('https://github.com/abilityai/trinity')
  })
})

describe('the tag card', () => {
  it('says tags reach the Determinity Inbox', async () => {
    const store = useClientPortalStore()
    store.openMention = vi.fn(async () => ({
      id: 'm1', agent_name: 'scout', state: 'unread', created_at: '2026-10-10T10:00:00Z', tagged_by: 'Alice Archer',
      conversation: { kind: 'room', id: null, label: 'Pricing review' },
      can_see: false, message: null, context: [], can_let_you_in: ['Alice Archer'],
    }))
    const item = { key: 'mention:m1', type: 'mention', id: 'm1', agent_name: 'scout',
      mention: { id: 'm1', tagged_by: 'Alice Archer', conversation: { kind: 'room', label: 'Pricing review' } } }
    wrapper = mount(PortalMentionCard, { props: { item }, global: { plugins: [router] } })
    await flushPromises()
    const note = wrapper.find('[data-testid="inbox-mention-reach"]').text()
    expect(note).toContain(`in your ${BRAND.name} Inbox`)
    expect(note).not.toContain('Trinity')
  })
})
