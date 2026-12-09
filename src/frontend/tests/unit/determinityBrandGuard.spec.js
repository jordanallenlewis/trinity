/**
 * Guard for the Determinity brand layer (determinity:brand).
 *
 * Two ways a Trinity identity can creep back into the UI without any single
 * surface test noticing, because a new screen or a new string never had a test:
 *
 *  1. A Trinity logo is imported or drawn: `trinity-logo*.svg`, the mobile
 *     Trinity icons, or the `TrinityMark` component. Only the component's own
 *     file may mention them.
 *  2. A line a person reads says "Trinity". That is the template of a .vue
 *     file, the string literals of its script block, and the string literals
 *     of a .js file. Technical uses are allowed by pattern (Trinity MCP,
 *     Trinity access key, another Trinity instance, Powered by Trinity, ...,
 *     see TECHNICAL in helpers/brandScan.js). Every other line is either read
 *     from BRAND.name or listed in determinityBrandBaseline.json with its
 *     reason.
 *
 * The baseline can only shrink: a hit that is not in it fails, and so does an
 * entry that no longer matches a line (it is stale and has to be deleted).
 *
 * Both scans read the source tree, because the point is to cover files that no
 * spec mounts.
 *
 * @source-text-pin: a guard over the whole of src/, not over one component. A
 * word in a file no spec mounts cannot be proved by a mount, so the source text
 * is what is read; the scanner's own cases are exercised on strings and on real
 * files below.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'fs'
import { join, relative } from 'path'
import { fileURLToPath } from 'url'
import { parse as babelParse } from '@babel/parser'
import { analyse, commentChars, logoHits, maskSpans, nameHits, tokenizeJs } from './helpers/brandScan.js'

const SRC = fileURLToPath(new URL('../../src/', import.meta.url))
const BASELINE = JSON.parse(readFileSync(fileURLToPath(new URL('./determinityBrandBaseline.json', import.meta.url)), 'utf8'))

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

const code = walk(SRC)
  .map((f) => relative(SRC, f))
  .filter((rel) => /\.(vue|js)$/.test(rel))
  .map((rel) => ({ rel, name: rel.split('/').pop(), text: readFileSync(join(SRC, rel), 'utf8') }))
const byRel = (rel) => code.find((f) => f.rel === rel)

// The mark component's own definition.
const LOGO_ALLOWLIST = new Set(['TrinityMark.vue'])

const key = (file, line) => `${file}\u0000${line}`

/** Compare the lines found with the baseline: what is new, and what is stale. */
function compare(found, baseline) {
  const have = new Map()
  for (const [file, line] of found) have.set(key(file, line), (have.get(key(file, line)) || 0) + 1)
  const listed = new Map()
  for (const e of baseline.entries) listed.set(key(e.file, e.line), (listed.get(key(e.file, e.line)) || 0) + (e.count || 1))
  const unlisted = []
  const stale = []
  for (const [k, n] of have) if ((listed.get(k) || 0) < n) unlisted.push(k.replace('\u0000', ': '))
  for (const [k, n] of listed) if ((have.get(k) || 0) < n) stale.push(k.replace('\u0000', ': '))
  return { unlisted, stale }
}

function foundNames() {
  const out = []
  for (const f of code) for (const h of nameHits(f.rel, f.text)) out.push([f.rel, h.text])
  return out
}

describe('no Trinity logo outside the allowlist', () => {
  it('no source file imports or draws trinity-logo*.svg, the mobile Trinity icons or TrinityMark', () => {
    const offenders = code
      .filter((f) => !LOGO_ALLOWLIST.has(f.name))
      .flatMap((f) => logoHits(f.rel, f.text).map((h) => `${f.rel}:${h.no}: ${h.text}`))
    expect(offenders).toEqual([])
  })
})

describe('no visible text names this product Trinity', () => {
  it('every line a person reads either takes the name from the brand config or is in the baseline', () => {
    const { unlisted } = compare(foundNames(), BASELINE)
    expect(unlisted).toEqual([])
  })

  it('every baseline entry still matches a line (the baseline only shrinks)', () => {
    const { stale } = compare(foundNames(), BASELINE)
    expect(stale).toEqual([])
  })

  it('every baseline entry names a file, an exact line and a reason', () => {
    for (const e of BASELINE.entries) {
      expect(byRel(e.file), `${e.file} is not a source file`).toBeTruthy()
      expect(e.line.trim()).toBe(e.line)
      expect(String(e.reason || '').length, `${e.file}: ${e.line} has no reason`).toBeGreaterThan(8)
    }
  })

  it('compares by file and exact line, counted', () => {
    const one = { entries: [{ file: 'a.vue', line: 'x Trinity', reason: 'because' }] }
    expect(compare([['a.vue', 'x Trinity']], one)).toEqual({ unlisted: [], stale: [] })
    expect(compare([['a.vue', 'x Trinity'], ['a.vue', 'x Trinity']], one).unlisted).toHaveLength(1)
    expect(compare([['b.vue', 'x Trinity']], one).unlisted).toHaveLength(1)
    expect(compare([], one).stale).toHaveLength(1)
  })
})

describe('the scanner reads source the way the guard needs', () => {
  const planted = {
    logoImport: "import TrinityMark from '@/components/TrinityMark.vue'",
    logoFile: "import logo from '@/assets/trinity-logo.svg'",
    oldIcon: "const icon = '/icons/trinity-mobile-192.png'",
    appleIcon: "const touch = '/icons/apple-touch-icon-mobile.png'",
    stringName: "const q = 'Have a Trinity account?'",
  }

  it('does not let a "/*" inside a string hide the code that follows', () => {
    const t = "const a = 'image/*'\nconst b = \"*/\"\nconst c = `${'x/*'}`\n/* real */ const d = 'Trinity here'\n// line comment"
    const spans = tokenizeJs(t).comments.map(([a, b]) => t.slice(a, b))
    expect(spans).toEqual(['/* real */', '// line comment'])
  })

  it('skips regular expressions that hold quotes or a slash-star', () => {
    const t = "const re = /['\"]/g\nconst glob = /a\\/*/\nconst x = 'Trinity'"
    expect(tokenizeJs(t).comments).toEqual([])
    expect(nameHits('a.js', t)).toHaveLength(1)
  })

  it('ignores a mention in a comment, in script or template', () => {
    expect(nameHits('a.js', "// Trinity\n/* Trinity */\nconst a = 1")).toEqual([])
    expect(logoHits('a.js', '// trinity-logo\n/* TrinityMark */')).toEqual([])
    const vue = '<template>\n  <!-- Trinity -->\n  <p>ok</p>\n</template>\n<script setup>\n// Trinity\n</script>'
    expect(nameHits('a.vue', vue)).toEqual([])
  })

  it('reads the template, and the strings of the script block, of a .vue file', () => {
    const vue = "<template>\n  <p>Welcome to Trinity.</p>\n</template>\n<script setup>\nconst a = 'Welcome to Trinity.'\nconst b = `x ${'Trinity'}`\n</script>"
    expect(nameHits('a.vue', vue).map((h) => h.no)).toEqual([2, 5, 6])
  })

  it('lets a technical use through and nothing around it', () => {
    expect(nameHits('a.js', "const a = 'Trinity MCP server, another Trinity instance, Powered by Trinity'")).toEqual([])
    expect(nameHits('a.js', "const a = 'Trinity MCP and Trinity is set up'")).toHaveLength(1)
    expect(nameHits('a.js', "const a = 'this Trinity instance'")).toHaveLength(1)
    expect(nameHits('a.js', "const a = 'another Trinity instance'")).toEqual([])
  })

  // The four files whose old comment mask swallowed hundreds of lines.
  const WIDE = ['components/chat/ChatInput.vue', 'components/CredentialsPanel.vue', 'stores/sessions.js', 'components/portal/portalFiles.js']

  // The parser is the reference for what a comment is in script code.
  const scriptSegments = (f) => {
    if (f.rel.endsWith('.js')) return [[0, f.text.length]]
    return [...f.text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/g)].map((m) => {
      const a = m.index + m[0].indexOf('>') + 1
      return [a, a + m[1].length]
    })
  }
  const parserComments = (src) => babelParse(src, { sourceType: 'module', errorRecovery: true, plugins: ['jsx'] }).comments.map((c) => [c.start, c.end])

  it('finds exactly the comments a JavaScript parser finds, in every script in src', () => {
    const differ = []
    for (const f of code) {
      for (const [a, b] of scriptSegments(f)) {
        const src = f.text.slice(a, b)
        if (JSON.stringify(tokenizeJs(src).comments) !== JSON.stringify(parserComments(src))) differ.push(f.rel)
      }
    }
    expect(differ).toEqual([])
  })

  it.each(WIDE)('masks no more of %s than its real comments', (rel) => {
    const f = byRel(rel)
    expect(f, `${rel} moved: update this list`).toBeTruthy()
    const real = scriptSegments(f).reduce((n, [a, b]) => n + parserComments(f.text.slice(a, b)).reduce((m, [x, y]) => m + (y - x), 0), 0)
    const htmlComments = [...f.text.matchAll(/<!--[\s\S]*?-->/g)].reduce((n, m) => n + m[0].length, 0)
    const cssComments = [...f.text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].reduce((n, m) => n + [...m[1].matchAll(/\/\*[\s\S]*?\*\//g)].reduce((k, c) => k + c[0].length, 0), 0)
    expect(commentChars(f.rel, f.text)).toBeLessThanOrEqual(real + htmlComments + cssComments)
    expect(maskSpans(f.text, analyse(f.rel, f.text).comments).length).toBe(f.text.length)
  })

  const wherever = (rel, extraTemplate, extraScript) => {
    const f = byRel(rel)
    let t = f.text
    if (extraTemplate && rel.endsWith('.vue')) t = t.replace(/<\/template>(?![\s\S]*<\/template>)/, `${extraTemplate}\n</template>`)
    if (extraScript) {
      if (rel.endsWith('.vue')) t = t.replace(/<\/script>(?![\s\S]*<\/script>)/, `${extraScript}\n</script>`)
      else t += `\n${extraScript}\n`
    }
    return t
  }

  it.each(WIDE)('still sees a planted logo or name at the end of %s', (rel) => {
    const f = byRel(rel)
    expect(logoHits(rel, f.text)).toEqual([])
    expect(nameHits(rel, f.text).filter((h) => !BASELINE.entries.some((e) => e.file === rel && e.line === h.text))).toEqual([])
    for (const plant of [planted.logoImport, planted.logoFile, planted.oldIcon, planted.appleIcon]) {
      expect(logoHits(rel, wherever(rel, null, plant)).length, plant).toBeGreaterThan(0)
    }
    expect(nameHits(rel, wherever(rel, null, planted.stringName)).length).toBeGreaterThan(0)
    if (rel.endsWith('.vue')) {
      expect(logoHits(rel, wherever(rel, '<TrinityMark />')).length).toBeGreaterThan(0)
      expect(logoHits(rel, wherever(rel, '<img src="/icons/trinity-mobile.svg" />')).length).toBeGreaterThan(0)
      expect(logoHits(rel, wherever(rel, '<img src="/icons/apple-touch-icon-mobile.png" />')).length).toBeGreaterThan(0)
      expect(nameHits(rel, wherever(rel, '<p>Have a Trinity account?</p>')).length).toBeGreaterThan(0)
    }
  })
})
