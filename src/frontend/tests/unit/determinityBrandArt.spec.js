// @vitest-environment jsdom
/**
 * The final Determinity art, tokens, fonts and credit strings (determinity:brand).
 *
 * The page shell, the manifest and the font files are read from disk, because
 * the browser reads them before any component mounts. The credit, the sign-in
 * small print and the Admin Login toggle are mounted and checked as rendered.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import { readFileSync, existsSync, readdirSync } from 'fs'
import { fileURLToPath } from 'url'

vi.hoisted(() => {
  window.matchMedia = window.matchMedia || ((q) => ({
    matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }))
})
vi.mock('axios', () => {
  const inst = { get: vi.fn(async () => ({ data: {} })), post: vi.fn(async () => ({ data: {} })), put: vi.fn(), delete: vi.fn(),
    defaults: { headers: { common: {} } }, interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } } }
  return { default: { ...inst, create: () => inst } }
})
vi.mock('@/api', () => ({ default: { get: vi.fn(async () => ({ data: {} })), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }))

import { BRAND } from '@/brand/brand'
import PoweredByTrinity from '@/brand/PoweredByTrinity.vue'
import Login from '@/views/Login.vue'

const path = (rel) => fileURLToPath(new URL(rel, import.meta.url))
const raw = (rel) => readFileSync(path(rel), 'utf8')
const FRONTEND = '../../'
const Blank = { template: '<div />' }

const hexes = (css, block) => {
  const body = css.match(new RegExp(`${block}\\s*\\{([^}]*)\\}`))[1]
  return Object.fromEntries([...body.matchAll(/--dtm-([a-z-]+):\s*(#[0-9A-Fa-f]{6})/g)].map((m) => [m[1], m[2].toUpperCase()]))
}
const pngSize = (file) => {
  const b = readFileSync(path(file))
  return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`
}

// The two exact credit strings come from the attribution file.
const ATTRIBUTION = raw('../../src/brand/attribution.txt').split('\n')
const FOOTER_LINE = ATTRIBUTION.find((l) => l.startsWith('Footer line')).split('): ')[1]
const SMALL_PRINT = ATTRIBUTION.find((l) => l.startsWith('Login small print: ')).slice('Login small print: '.length)

let wrapper
beforeEach(() => { setActivePinia(createPinia()) })
afterEach(() => { wrapper?.unmount(); wrapper = null })

describe('the credit strings', () => {
  it('match the attribution file exactly', () => {
    expect(FOOTER_LINE).toBe('Powered by Trinity')
    expect(BRAND.poweredBy.text).toBe(FOOTER_LINE)
    expect(BRAND.independence).toBe(SMALL_PRINT)
    expect(SMALL_PRINT).toBe('Determinity is an independent fork of Trinity by Ability AI. Not affiliated with or endorsed by Ability AI.')
  })

  it('render as a text link: "Powered by" muted, "Trinity" at weight 600, no image', () => {
    wrapper = mount(PoweredByTrinity)
    expect(wrapper.text()).toBe(FOOTER_LINE)
    expect(wrapper.attributes('href')).toBe('https://github.com/abilityai/trinity')
    expect(wrapper.find('img').exists()).toBe(false)
    const [lead, name] = wrapper.findAll('span')
    expect(lead.text()).toBe('Powered by')
    expect(name.text()).toBe('Trinity')
    expect(wrapper.classes().join(' ')).toContain('text-[11px]')
    expect(wrapper.classes()).toContain('text-[color:var(--dtm-muted)]')
    expect(name.classes()).toContain('font-semibold')
  })
})

describe('the sign-in page', () => {
  const mountLogin = async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: Blank }, { path: '/login', component: Blank }] })
    await router.push('/login')
    const auth = (await import('@/stores/auth')).useAuthStore()
    auth.modeDetected = true
    auth.isLoading = false
    auth.emailAuthEnabled = true
    auth.emailCodeLoginEnabled = true
    auth.fetchSsoProviders = vi.fn(async () => [])
    wrapper = mount(Login, { global: { plugins: [router] } })
    await flushPromises()
    return wrapper
  }

  it('draws the Determinity mark beside the name, each mark on its own ground', async () => {
    const w = await mountLogin()
    const imgs = w.find('h2').findAll('img')
    expect(imgs.map((i) => i.attributes('src'))).toEqual([BRAND.mark.light, BRAND.mark.dark])
    expect(imgs[0].classes()).toContain('dark:hidden')
    expect(imgs[1].classes()).toContain('hidden')
    expect(imgs[1].classes()).toContain('dark:block')
    expect(w.find('h2').html()).not.toMatch(/trinity-logo|5043 8108/)
  })

  it('carries the small print from the attribution file', async () => {
    const w = await mountLogin()
    expect(w.find('[data-testid="login-independence"]').text()).toBe(SMALL_PRINT)
  })

  it('shows the Admin Login toggle with an icon drawing, not an emoji', async () => {
    const w = await mountLogin()
    const toggle = w.findAll('button').find((b) => b.text().includes('Admin Login'))
    expect(toggle).toBeTruthy()
    expect(toggle.find('svg').exists()).toBe(true)
    expect(w.text()).not.toMatch(/\u{1F510}/u)
  })

  it('shows the Admin Login panel with an inline lock drawing, not an emoji', async () => {
    const w = await mountLogin()
    await w.findAll('button').find((b) => b.text().includes('Admin Login')).trigger('click')
    await flushPromises()
    const heading = w.findAll('p').find((p) => p.text() === 'Admin Login')
    expect(heading).toBeTruthy()
    const lock = heading.find('svg')
    expect(lock.exists()).toBe(true)
    expect(lock.attributes('viewBox')).toBe('0 0 20 20')
    expect(lock.find('path').exists()).toBe(true)
    expect(heading.text()).toBe('Admin Login')
    expect(w.find('#adminIdentifier').exists()).toBe(true)
    expect(heading.element.parentElement.textContent).not.toMatch(/\p{Extended_Pictographic}/u)
    expect(w.text()).not.toMatch(/[\u{1F510}\u{1F512}\u{1F513}]/u)
  })
})

describe('the page shell', () => {
  // @source-text-pin: index.html, the manifest and the icon files are read by
  // the browser before the app mounts, so there is no component to render.
  const index = raw('../../index.html')
  const links = [...index.matchAll(/<link\s+([^>]*)>/g)].map((m) => Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]])))
  const iconLinks = links.filter((l) => /icon/.test(l.rel))

  it('is titled exactly Determinity', () => {
    expect(index).toMatch(/<title>Determinity<\/title>/)
  })

  it('links the final favicon, the 32 and 192 PNGs, the .ico and the apple touch icon, all present on disk', () => {
    const byHref = Object.fromEntries(iconLinks.map((l) => [l.href, l]))
    expect(Object.keys(byHref).sort()).toEqual([
      '/favicon.ico', '/icons/apple-touch-icon.png', '/icons/favicon.svg', '/icons/icon-192.png', '/icons/icon-32.png',
    ])
    for (const href of Object.keys(byHref)) expect(existsSync(path(`${FRONTEND}public${href}`)), href).toBe(true)
    expect(iconLinks.find((l) => l.rel === 'apple-touch-icon').href).toBe('/icons/apple-touch-icon.png')
    expect(pngSize('../../public/icons/apple-touch-icon.png')).toBe('180x180')
    expect(pngSize('../../public/icons/icon-32.png')).toBe('32x32')
    expect(pngSize('../../public/icons/icon-192.png')).toBe('192x192')
    expect(index).not.toMatch(/trinity-mobile|apple-touch-icon-mobile|\/brand\//)
  })

  it('has the manifest name, colours, four Determinity icons and the kept shortcuts', () => {
    const m = JSON.parse(raw('../../public/mobile-manifest.json'))
    expect(m.name).toBe('Determinity')
    expect(m.short_name).toBe('Determinity')
    expect(m.theme_color).toBe('#0A1417')
    expect(m.background_color).toBe('#0A1417')
    expect(m.icons.map((i) => `${i.src} ${i.sizes} ${i.purpose || 'any'}`)).toEqual([
      '/icons/determinity-192.png 192x192 any',
      '/icons/determinity-512.png 512x512 any',
      '/icons/determinity-maskable-192.png 192x192 maskable',
      '/icons/determinity-maskable-512.png 512x512 maskable',
    ])
    for (const i of m.icons) expect(pngSize(`${FRONTEND}public${i.src}`)).toBe(i.sizes)
    expect(m.shortcuts.map((s) => s.name)).toEqual(['Agents', 'Ops'])
    for (const s of m.shortcuts) expect(s.icons).toEqual([{ src: '/icons/determinity-192.png', sizes: '192x192' }])
    expect(JSON.stringify(m)).not.toMatch(/trinity-mobile|\/brand\//)
  })
})

describe('the tokens', () => {
  const css = raw('../../src/brand/tokens.css')
  const json = JSON.parse(raw('../../src/brand/tokens.json'))

  it('agree between tokens.css and tokens.json, in both themes', () => {
    for (const [theme, block] of [['light', ':root'], ['dark', '\\.dark']]) {
      const fromCss = hexes(css, block)
      for (const [k, v] of Object.entries(json[theme])) {
        expect(fromCss[k.toLowerCase()], `${theme}.${k}`).toBe(v.toUpperCase())
      }
    }
  })

  it('map every gray step of the evaluated Tailwind config to the brand tokens', async () => {
    const config = (await import('../../tailwind.config.js')).default
    const gray = config.theme.extend.colors.gray
    const { light, dark } = json
    // Steps that are a token as it stands, and the four blends written out (blend of two tokens, then rounded per channel).
    const expected = {
      50: light.bg, 100: dark.text, 200: light.border, 300: '#b1c7c7', 400: dark.muted, 500: '#5c7478',
      600: light.muted, 700: dark.border, 750: '#182d30', 800: dark.surface, 900: dark.bg, 950: '#050a0c',
    }
    expect(Object.keys(gray).map(Number).sort((a, b) => a - b)).toEqual(Object.keys(expected).map(Number))
    for (const [step, hex] of Object.entries(expected)) expect(gray[step].toLowerCase(), `gray-${step}`).toBe(hex.toLowerCase())
    expect(config.theme.extend.fontFamily).toEqual({ sans: ['var(--dtm-font-sans)'], mono: ['var(--dtm-font-mono)'] })
  })

  it('are loaded by the stylesheet and used by the Tailwind config', () => {
    const style = raw('../../src/style.css')
    expect(style).toMatch(/@import '\.\/brand\/tokens\.css'/)
    expect(style).toMatch(/@import '\.\/brand\/fonts\.css'/)
    const config = raw('../../tailwind.config.js')
    expect(config).toContain("require('./src/brand/tokens.json')")
    expect(config).toMatch(/gray: dtmGray/)
    expect(config).toMatch(/50: dtm\.light\.bg/)
    expect(config).toMatch(/800: dtm\.dark\.surface/)
    expect(config).toMatch(/900: dtm\.dark\.bg/)
    expect(config).toMatch(/sans: \['var\(--dtm-font-sans\)'\]/)
    expect(config).toMatch(/mono: \['var\(--dtm-font-mono\)'\]/)
  })

  it('colour each mark with its own ground', () => {
    const ink = (f) => raw(`../../src/brand/${f}`).match(/stroke="(#[0-9A-Fa-f]{6})"/)[1].toUpperCase()
    expect(ink('mark-light.svg')).toBe(json.light.primary.toUpperCase())
    expect(ink('mark-dark.svg')).toBe(json.dark.primary.toUpperCase())
    expect(raw('../../src/brand/mark-light.svg')).toContain('#B8690A')
    expect(raw('../../src/brand/mark-dark.svg')).toContain(json.dark.accent.toUpperCase())
    expect(raw('../../src/brand/app-icon.svg')).toContain('fill="#0C1A1D"')
  })
})

describe('the fonts', () => {
  it('declares each of the eight @font-face rules with its family, weight, style, file and display', () => {
    const css = raw('../../src/brand/fonts.css').replace(/\/\*[\s\S]*?\*\//g, '')
    const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => Object.fromEntries(
      m[1].split(';').map((d) => d.trim()).filter(Boolean).map((d) => [d.slice(0, d.indexOf(':')).trim(), d.slice(d.indexOf(':') + 1).trim()])))
    const want = []
    for (const [family, slug] of [['IBM Plex Sans', 'sans'], ['IBM Plex Mono', 'mono']]) {
      for (const weight of [400, 500, 600, 700]) {
        want.push({
          'font-family': `'${family}'`, 'font-weight': String(weight), 'font-style': 'normal', 'font-display': 'swap',
          src: `url('./fonts/ibm-plex-${slug}-latin-${weight}-normal.woff2') format('woff2')`,
        })
      }
    }
    expect(faces).toEqual(want)
    for (const f of faces) expect(existsSync(path(`../../src/brand/${f.src.match(/url\('\.\/([^']+)'\)/)[1]}`))).toBe(true)
  })

  const dir = '../../src/brand/fonts/'
  const files = readdirSync(path(dir))
  const woff = files.filter((f) => f.endsWith('.woff2'))

  it('ship Sans and Mono at 400, 500, 600 and 700, each family with its licence next to it', () => {
    for (const fam of ['sans', 'mono']) {
      for (const w of [400, 500, 600, 700]) expect(woff).toContain(`ibm-plex-${fam}-latin-${w}-normal.woff2`)
      const lic = raw(`${dir}LICENSE-ibm-plex-${fam}.txt`)
      expect(lic).toContain('SIL Open Font License, Version 1.1')
    }
    expect(woff).toHaveLength(8)
  })

  it('have their licence files imported by the brand config so the build ships them', () => {
    expect(BRAND.fontLicenses.sans).toMatch(/LICENSE-ibm-plex-sans/)
    expect(BRAND.fontLicenses.mono).toMatch(/LICENSE-ibm-plex-mono/)
    expect(raw('../../src/brand/brand.js')).toMatch(/LICENSE-ibm-plex-sans\.txt\?url/)
    expect(raw('../../src/brand/brand.js')).toMatch(/LICENSE-ibm-plex-mono\.txt\?url/)
  })

  it('are declared in @font-face for every file', () => {
    const css = raw('../../src/brand/fonts.css')
    for (const f of woff) expect(css, f).toContain(`./fonts/${f}`)
    expect((css.match(/@font-face/g) || []).length).toBe(8)
    expect(css).toMatch(/font-family: 'IBM Plex Sans'; font-weight: 600/)
  })

  it('are named in the third-party notice with the licence', () => {
    const notice = raw('../../../../NOTICE')
    expect(notice).toMatch(/IBM Plex Sans and IBM Plex Mono/)
    expect(notice).toMatch(/SIL Open Font License 1\.1/)
  })
})
