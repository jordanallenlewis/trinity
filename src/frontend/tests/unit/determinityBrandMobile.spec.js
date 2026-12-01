// @vitest-environment jsdom
/**
 * Determinity brand on the mobile page /m (determinity:brand).
 * MOUNTED: the sign-in heading and mark, the header name, the credit, and the
 * home-screen title and icon the page adds to the document.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises, RouterLinkStub } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { readFileSync } from 'fs'
import { fileURLToPath, URL as NodeURL } from 'url'

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: { tab: 'ops' } }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/utils/boundedHttp', () => ({
  http: { get: vi.fn(async () => ({ data: { items: [], count: 0 } })), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

import { useAuthStore } from '@/stores/auth'
import MobileAdmin from '@/views/MobileAdmin.vue'
import { BRAND } from '@/brand/brand'

let wrapper
async function mountView(signedIn) {
  const pinia = createPinia()
  setActivePinia(pinia)
  useAuthStore().isAuthenticated = signedIn
  wrapper = mount(MobileAdmin, {
    global: { plugins: [pinia], stubs: { LoadFailed: true, InlineError: true, RouterLink: RouterLinkStub } },
  })
  await flushPromises()
  return wrapper
}

function expectCredit(w) {
  const link = w.find('[data-testid="powered-by-trinity"]')
  expect(link.exists()).toBe(true)
  expect(link.text()).toBe('Powered by Trinity')
  expect(link.attributes('href')).toBe('https://github.com/abilityai/trinity')
}

beforeEach(() => { document.head.innerHTML = ''; document.body.innerHTML = '' })
afterEach(() => { wrapper?.unmount(); wrapper = null })

describe('/m signed out', () => {
  it('names the page Determinity Mobile, with the Determinity mark and the credit', async () => {
    const w = await mountView(false)
    expect(w.find('.login-logo h1').text()).toBe(`${BRAND.name} Mobile`)
    expect(w.find('.login-logo img').attributes('src')).toBe(BRAND.mark.dark)
    expect(w.html()).not.toContain('M5043 8108')
    expect(w.html()).not.toMatch(/trinity-logo|trinity-mobile/i)
    expectCredit(w)
  })
})

describe('/m signed in', () => {
  it('names the header Determinity and carries the credit', async () => {
    const w = await mountView(true)
    expect(w.find('header h1').text()).toBe(BRAND.name)
    expectCredit(w)
  })

  it('sets the home-screen title and icon to Determinity', async () => {
    await mountView(true)
    const title = document.head.querySelector('meta[name="apple-mobile-web-app-title"]')
    expect(title.getAttribute('content')).toBe(BRAND.name)
    const icon = document.head.querySelector('link[rel="apple-touch-icon"]')
    expect(icon.getAttribute('href')).toBe('/icons/apple-touch-icon.png')
    expect(document.head.innerHTML).not.toMatch(/trinity-mobile|apple-touch-icon-mobile/i)
  })
})

describe('the /m credit colour', () => {
  // The credit carries its own muted "Powered by" and primary "Trinity" colours (PoweredByTrinity.vue);
  // a colour class on the link or on a parent would repaint the muted part.
  for (const signedIn of [false, true]) {
    it(`is not repainted by a colour class (signed ${signedIn ? 'in' : 'out'})`, async () => {
      const w = await mountView(signedIn)
      const link = w.find('[data-testid="powered-by-trinity"]')
      for (let el = link.element; el && el !== w.element.parentElement; el = el.parentElement) {
        expect(el.className, el.tagName).not.toMatch(/(^|\s)!?text-(action-primary|indigo|blue)/)
      }
      expect(link.classes()).toContain('text-[color:var(--dtm-muted)]')
    })
  }
})

describe('the /m service worker', () => {
  it('keeps its cache under the Determinity name, not the old Trinity one', () => {
    const sw = readFileSync(fileURLToPath(new NodeURL('../../public/mobile-sw.js', import.meta.url)), 'utf8')
    expect(sw.split('\n')[0]).toBe("const CACHE_NAME = 'determinity-mobile-v1'")
    expect(sw).not.toMatch(/trinity-mobile/i)
  })
})
