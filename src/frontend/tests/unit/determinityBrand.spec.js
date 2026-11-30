// @vitest-environment jsdom
/**
 * Determinity brand surfaces (determinity:brand).
 *
 * The UI shows the Determinity name and mark and credits Trinity with a
 * "Powered by Trinity" link to the upstream project. No Trinity logo renders
 * while `poweredBy.showLogo` is false. MOUNTED: the name, the mark and the
 * credit are template output, so only a render proves they reach the page.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import { readFileSync, readdirSync } from 'fs'
import { fileURLToPath } from 'url'

vi.hoisted(() => {
  window.matchMedia = window.matchMedia || ((q) => ({
    matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }))
})
vi.mock('@/utils/websocket', () => ({ useWebSocket: () => ({ isConnected: { value: true } }) }))
vi.mock('@/composables/useBuildInfo', () => ({
  useBuildInfo: () => ({ load: () => Promise.resolve(), info: { value: null }, displayVersion: { value: '' }, isMissing: { value: false } }),
}))
vi.mock('axios', () => {
  const inst = { get: vi.fn(async () => ({ data: {} })), post: vi.fn(async () => ({ data: {} })), put: vi.fn(), delete: vi.fn(),
    defaults: { headers: { common: {} } }, interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } } }
  return { default: { ...inst, create: () => inst } }
})
vi.mock('@/api', () => ({ default: { get: vi.fn(async () => ({ data: {} })), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }))

import { BRAND, poweredByShowsLogo } from '@/brand/brand'
import PoweredByTrinity from '@/brand/PoweredByTrinity.vue'
import NavBar from '@/components/NavBar.vue'
import Login from '@/views/Login.vue'
import PortalBrand from '@/components/portal/PortalBrand.vue'
import FirstRunRail from '@/components/onboarding/FirstRunRail.vue'
import { useAuthStore } from '@/stores/auth'

const raw = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const TRINITY_LOGO = /trinity-logo|trinity-mobile/i
const Blank = { template: '<div />' }

let wrapper
beforeEach(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  setActivePinia(createPinia())
})
afterEach(() => { wrapper?.unmount(); wrapper = null })

function expectCredit(w) {
  const link = w.find('[data-testid="powered-by-trinity"]')
  expect(link.exists()).toBe(true)
  expect(link.text()).toBe('Powered by Trinity')
  expect(link.attributes('href')).toBe('https://github.com/abilityai/trinity')
  expect(link.find('img').exists()).toBe(false)
}

function imageSources(w) {
  return w.findAll('img').map((i) => i.attributes('src') || '')
}

describe('brand values', () => {
  it('names the product Determinity and credits Trinity upstream', () => {
    expect(BRAND.name).toBe('Determinity')
    expect(BRAND.workspaceName).toBe('Determinity Workspace')
    expect(BRAND.poweredBy.text).toBe('Powered by Trinity')
    expect(BRAND.poweredBy.href).toBe('https://github.com/abilityai/trinity')
  })

  it('shows a logo only when the switch is on AND an asset is set', () => {
    expect(BRAND.poweredBy.showLogo).toBe(false)
    expect(poweredByShowsLogo()).toBe(false)
    expect(poweredByShowsLogo({ showLogo: true, logo: null })).toBe(false)
    expect(poweredByShowsLogo({ showLogo: false, logo: 'x.svg' })).toBe(false)
    expect(poweredByShowsLogo({ showLogo: true, logo: 'x.svg' })).toBe(true)
  })

  it('ships no Trinity logo file in the brand folders', () => {
    for (const rel of ['../../src/brand/assets/', '../../public/brand/']) {
      const files = readdirSync(fileURLToPath(new URL(rel, import.meta.url)))
      expect(files.filter((f) => /trinity/i.test(f))).toEqual([])
    }
  })
})

describe('the credit renders', () => {
  it('as a text link to upstream, with no logo', () => {
    wrapper = mount(PoweredByTrinity)
    expectCredit(wrapper)
    expect(wrapper.attributes('rel')).toContain('noopener')
  })
})

describe('the nav bar', () => {
  it('shows the Determinity name and mark, the credit, and no Trinity logo', async () => {
    useAuthStore().user = { username: 'someone', role: 'admin' }
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: Blank }] })
    await router.push('/')
    wrapper = mount(NavBar, {
      global: {
        plugins: [router],
        stubs: { RouterLink: { props: ['to'], template: '<a><slot /></a>' }, BaseModal: true, ThemeChoice: true },
      },
    })
    await flushPromises()
    expect(wrapper.find('h1').text()).toBe('Determinity')
    const srcs = imageSources(wrapper)
    expect(srcs).toEqual(expect.arrayContaining([BRAND.mark.light, BRAND.mark.dark]))
    expect(srcs.some((s) => TRINITY_LOGO.test(s))).toBe(false)
    expectCredit(wrapper)
  })
})

describe('the sign-in page', () => {
  it('shows the Determinity name and the credit', async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: Blank }, { path: '/login', component: Blank }] })
    await router.push('/login')
    wrapper = mount(Login, { global: { plugins: [router] } })
    await flushPromises()
    expect(wrapper.find('h2').text()).toBe('Determinity')
    expectCredit(wrapper)
  })
})

describe('the Workspace corner', () => {
  it('shows the Determinity Workspace name and mark, no Trinity logo', () => {
    wrapper = mount(PortalBrand, { global: { stubs: { RouterLink: { props: ['to'], template: '<a><slot /></a>' } } } })
    expect(wrapper.text()).toContain('Determinity Workspace')
    const srcs = imageSources(wrapper)
    expect(srcs).toEqual(expect.arrayContaining([BRAND.mark.light, BRAND.mark.dark]))
    expect(srcs.some((s) => TRINITY_LOGO.test(s))).toBe(false)
  })
})

describe('the page shell', () => {
  // @source-text-pin: index.html and the web manifest are static files read
  // before the app mounts, so there is no component to render.
  it('titles the page and the installed app as Determinity, with Determinity icons', () => {
    const index = raw('../../index.html')
    const manifest = JSON.parse(raw('../../public/mobile-manifest.json'))
    expect(index).toContain('<title>Determinity')
    expect(index).not.toMatch(TRINITY_LOGO)
    expect(manifest.short_name).toBe('Determinity')
    expect(manifest.name).toContain('Determinity')
    expect(JSON.stringify(manifest)).not.toMatch(TRINITY_LOGO)
  })
})

describe('the public chat and first-run pages', () => {
  // @source-text-pin: both pages need a live backend to mount, so the check is
  // that each one takes its name and mark from the brand config and carries no
  // Trinity logo file.
  it.each(['PublicChat', 'SetupPassword'])('%s reads the name and mark from the brand config', (name) => {
    const src = raw(`../../src/views/${name}.vue`)
    expect(src).toContain("from '@/brand/brand'")
    expect(src).toContain('BRAND.name')
    expect(src).toContain('BRAND.mark')
    expect(src).not.toMatch(TRINITY_LOGO)
  })
})

describe('the first-run setup rail', () => {
  it('shows the Determinity name in its heading', () => {
    wrapper = mount(FirstRunRail, { props: { steps: [], states: {} } })
    expect(wrapper.text()).toContain(`Set up ${BRAND.name}`)
    expect(wrapper.text()).not.toContain('Set up Trinity')
  })
})
