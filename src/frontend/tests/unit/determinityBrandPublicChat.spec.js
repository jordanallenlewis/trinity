// @vitest-environment jsdom
/**
 * Determinity brand on the public chat page (determinity:brand).
 * MOUNTED: the page shows the Determinity name and mark, the Powered by
 * Trinity credit, and no Trinity logo.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('axios', () => {
  const instance = {
    get: vi.fn(async () => ({ data: { valid: true, agent_available: true, require_email: false, agent_name: 'fin' } })),
    post: vi.fn(async () => ({ data: {} })),
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
  }
  return { default: { ...instance, create: vi.fn(() => instance) } }
})
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { token: 'tok' }, query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))

import PublicChat from '../../src/views/PublicChat.vue'
import { BRAND } from '@/brand/brand'
import { expectMarksOnTheirGround } from './helpers/brandGround'

let wrapper
beforeEach(() => { localStorage.clear(); setActivePinia(createPinia()) })
afterEach(() => { wrapper?.unmount(); wrapper = null })

describe('the public chat page', () => {
  it('shows the Determinity name and mark, the credit, and no Trinity logo', async () => {
    wrapper = mount(PublicChat)
    await flushPromises()
    expect(wrapper.text()).toContain(BRAND.name)
    const srcs = wrapper.findAll('img').map((i) => i.attributes('src') || '')
    expect(srcs).toEqual(expect.arrayContaining([BRAND.mark.light, BRAND.mark.dark]))
    expect(srcs.filter((s) => /trinity/i.test(s))).toEqual([])
    expectMarksOnTheirGround(wrapper)
    expect(wrapper.html()).not.toContain('M5043 8108')
    const link = wrapper.find('[data-testid="powered-by-trinity"]')
    expect(link.exists()).toBe(true)
    expect(link.text()).toBe('Powered by Trinity')
    expect(link.attributes('href')).toBe('https://github.com/abilityai/trinity')
  })
})
