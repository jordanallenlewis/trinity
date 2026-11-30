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
import { expectMarksOnTheirGround } from './helpers/brandGround'
import PoweredByTrinity from '@/brand/PoweredByTrinity.vue'
import NavBar from '@/components/NavBar.vue'
import Login from '@/views/Login.vue'
import PortalBrand from '@/components/portal/PortalBrand.vue'
import FirstRunRail from '@/components/onboarding/FirstRunRail.vue'
import FirstRunConstellation from '@/components/onboarding/FirstRunConstellation.vue'
import StepDone from '@/components/onboarding/steps/StepDone.vue'
import { useAuthStore } from '@/stores/auth'

const raw = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const TRINITY_LOGO = /trinity-logo|trinity-mobile/i
// The first path of the Trinity logo artwork. It is checked against rendered
// markup (inline SVG), not only against file names.
const TRINITY_LOGO_PATH = 'M5043 8108'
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

// The credit is text: no class on it, or on any element above it in the bar,
// hides it at some width (`hidden`, `lg:hidden`, `max-md:hidden`, `invisible`).
function expectShownAtEveryWidth(el, root) {
  for (let n = el; n && n !== root.parentElement; n = n.parentElement) {
    const hiding = [...n.classList].filter((c) => /(^|:)(hidden|invisible)$/.test(c))
    expect(hiding, `${n.tagName.toLowerCase()}.${[...n.classList].join('.')}`).toEqual([])
  }
}

function imageSources(w) {
  return w.findAll('img').map((i) => i.attributes('src') || '')
}

// What a Trinity logo would look like in rendered output: an image whose source
// names a Trinity logo file, or inline SVG carrying the logo's path data.
function expectNoTrinityLogo(w) {
  expect(imageSources(w).filter((s) => TRINITY_LOGO.test(s))).toEqual([])
  expect(w.html()).not.toContain(TRINITY_LOGO_PATH)
  expect(w.html()).not.toMatch(TRINITY_LOGO)
}

function expectDeterminityMarks(w) {
  expect(imageSources(w)).toEqual(expect.arrayContaining([BRAND.mark.light, BRAND.mark.dark]))
  expectNoTrinityLogo(w)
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
    // Image and font files only: PoweredByTrinity.vue is the credit component.
    for (const rel of ['../../src/brand/', '../../src/brand/fonts/']) {
      const files = readdirSync(fileURLToPath(new URL(rel, import.meta.url)))
      expect(files.filter((f) => /trinity.*\.(svg|png|ico|webp|jpe?g|woff2?)$/i.test(f))).toEqual([])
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
    expectNoTrinityLogo(wrapper)
    expectCredit(wrapper)
    expectShownAtEveryWidth(wrapper.find('[data-testid="powered-by-trinity"]').element, wrapper.element)
    // Below sm the credit stacks under the wordmark so it cannot run under the right-hand controls.
    const group = wrapper.find('[data-testid="powered-by-trinity"]').element.parentElement
    expect(group.contains(wrapper.find('h1').element)).toBe(true)
    expect([...group.classList]).toEqual(expect.arrayContaining(['flex-col', 'sm:flex-row']))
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

  it('names Determinity in the Workspace hand-off line', async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: Blank }, { path: '/login', component: Blank }] })
    await router.push({ path: '/login', query: { email: 'member@example.com' } })
    const auth = useAuthStore()
    auth.modeDetected = true
    auth.isLoading = false
    auth.emailAuthEnabled = true
    auth.emailCodeLoginEnabled = true
    auth.fetchSsoProviders = vi.fn(async () => [])
    wrapper = mount(Login, { global: { plugins: [router] } })
    await flushPromises()
    const line = wrapper.find('[data-testid="login-workspace-handoff"]')
    expect(line.exists()).toBe(true)
    expect(line.text()).toContain(`This email has a ${BRAND.name} account`)
    expect(line.text()).not.toContain('Trinity')
  })
})

describe('the Workspace corner', () => {
  it('shows the Determinity Workspace name and mark, no Trinity logo', () => {
    wrapper = mount(PortalBrand, { global: { stubs: { RouterLink: { props: ['to'], template: '<a><slot /></a>' } } } })
    expect(wrapper.text()).toContain('Determinity Workspace')
    const srcs = imageSources(wrapper)
    expect(srcs).toEqual(expect.arrayContaining([BRAND.mark.light, BRAND.mark.dark]))
    expectNoTrinityLogo(wrapper)
  })
})

describe('the page shell', () => {
  // @source-text-pin: index.html and the web manifest are static files read
  // before the app mounts, so there is no component to render.
  it('titles the page and the installed app as Determinity, with Determinity icons', () => {
    const index = raw('../../index.html')
    const manifest = JSON.parse(raw('../../public/mobile-manifest.json'))
    expect(index).toContain('<title>Determinity</title>')
    expect(index).not.toMatch(TRINITY_LOGO)
    expect(manifest.short_name).toBe('Determinity')
    expect(manifest.name).toContain('Determinity')
    expect(JSON.stringify(manifest)).not.toMatch(TRINITY_LOGO)
  })
})

describe('the first-run setup rail', () => {
  it('shows the Determinity name and mark in its heading, and no Trinity logo', () => {
    wrapper = mount(FirstRunRail, { props: { steps: [], states: {} } })
    expect(wrapper.text()).toContain(`Set up ${BRAND.name}`)
    expect(wrapper.text()).not.toContain('Set up Trinity')
    expectDeterminityMarks(wrapper)
    expectMarksOnTheirGround(wrapper)
  })

  it('the constellation core shows the Determinity mark, not the Trinity logo', () => {
    wrapper = mount(FirstRunConstellation, { props: { lit: [1] } })
    expectDeterminityMarks(wrapper)
    expectMarksOnTheirGround(wrapper)
  })

  it('the last step names the product Determinity', () => {
    wrapper = mount(StepDone, { props: { steps: [], states: {}, lit: [] }, global: { stubs: { FirstRunStepHeader: true } } })
    expect(wrapper.html()).toContain(`${BRAND.name} is set up`)
    expect(wrapper.html()).not.toContain('Trinity is set up')
  })
})
