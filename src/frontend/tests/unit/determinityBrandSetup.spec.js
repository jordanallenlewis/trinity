// @vitest-environment jsdom
/**
 * Determinity brand on the first-time setup page (determinity:brand).
 * MOUNTED: heading, mark and credit are template output.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('axios', () => ({ default: { post: vi.fn(), get: vi.fn() } }))
vi.mock('vue-router', () => ({ useRoute: () => ({ query: {}, hash: '' }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock('../../src/router', () => ({ clearSetupCache: vi.fn(), getSetupClaimRequired: () => null }))
vi.mock('../../src/stores/auth', () => ({ useAuthStore: () => ({ loginWithCredentials: vi.fn() }) }))

import SetupPassword from '../../src/views/SetupPassword.vue'
import { BRAND } from '@/brand/brand'

let wrapper
afterEach(() => { wrapper?.unmount(); wrapper = null })

describe('the setup page', () => {
  it('welcomes the owner to Determinity, with the Determinity mark and the credit', () => {
    wrapper = mount(SetupPassword)
    expect(wrapper.find('h1').text()).toBe(`Welcome to ${BRAND.name}`)
    expect(wrapper.find('.eyebrow').text()).toBe(`${BRAND.name} · First-time setup`)
    expect(wrapper.text()).toContain(`owner of this ${BRAND.name} instance`)
    const srcs = wrapper.findAll('img').map((i) => i.attributes('src') || '')
    expect(srcs).toContain(BRAND.mark.dark)
    expect(srcs.filter((s) => /trinity/i.test(s))).toEqual([])
    expect(wrapper.html()).not.toContain('M5043 8108')
    const link = wrapper.find('[data-testid="powered-by-trinity"]')
    expect(link.exists()).toBe(true)
    expect(link.text()).toBe('Powered by Trinity')
    expect(link.attributes('href')).toBe('https://github.com/abilityai/trinity')
  })
})
