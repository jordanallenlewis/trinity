/**
 * Guard for the Determinity brand layer (determinity:brand).
 *
 * Two ways a Trinity identity can creep back into the UI without any single
 * surface test noticing, because a new screen or a new string never had a test:
 *
 *  1. A Trinity logo is imported or drawn. `trinity-logo*.svg` and the
 *     `TrinityMark` component carry the logo artwork; no source file may use
 *     them except the allowlist below (the component's own definition).
 *  2. A visible string names the product "Trinity" where it means THIS
 *     product. Technical uses stay ("Trinity MCP", "Trinity access key",
 *     "another Trinity instance" for a peer, API names), so this checks for the
 *     product-name phrasings that must read BRAND.name instead, not every
 *     mention of the word.
 *
 * Both scans read the source tree, because the point is to cover files that no
 * spec mounts.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'fs'
import { join, relative } from 'path'
import { fileURLToPath } from 'url'

const SRC = fileURLToPath(new URL('../../src/', import.meta.url))

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

const files = walk(SRC).map((f) => ({ rel: relative(SRC, f), name: f.split('/').pop(), text: readFileSync(f, 'utf8') }))
const code = files.filter((f) => /\.(vue|js)$/.test(f.rel))

// Files that may mention the logo artwork: the mark component's own definition.
const LOGO_ALLOWLIST = new Set(['TrinityMark.vue'])

// Product-name phrasings left as they are: administrator settings copy and
// server-facing messages that describe the platform software rather than this
// product's identity.
const NAME_ALLOWLIST = new Set([
  'hardeningGuide.js',
  'projectsUtils.js',
  'neverminedSpending.js',
  'Settings.vue',
])

const LOGO_USE = /trinity-logo|trinity-mobile|\bTrinityMark\b/

function withoutComments(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
}

// The product name used for THIS product, in text a person reads.
const PRODUCT_NAME_PHRASES = [
  />\s*Trinity\s*</,
  /\bTrinity Mobile\b/,
  /\bSet up Trinity\b/,
  /\bTrinity is set up\b/,
  /\bTrinity runs agents\b/,
  /\bHave a Trinity account\b/,
  /\bYour Trinity account\b/,
  /\byour Trinity account\b/,
  /\bsigned in to Trinity\b/i,
  /\bSign out of Trinity\b/,
  /\bthis Trinity( instance| address|\b[^ ]*\s*(—|-|\.|,|$))/,
  /\b(reach|reaching) Trinity\b/,
  /content: 'Trinity'/,
]

function templateOf(text) {
  const m = text.match(/<template>[\s\S]*<\/template>/)
  return m ? m[0] : ''
}

describe('no Trinity logo outside the allowlist', () => {
  it('no source file imports or draws trinity-logo*.svg, the mobile Trinity icons or TrinityMark', () => {
    const offenders = code
      .filter((f) => !LOGO_ALLOWLIST.has(f.name))
      .filter((f) => LOGO_USE.test(withoutComments(f.text)))
      .map((f) => f.rel)
    expect(offenders).toEqual([])
  })
})

describe('no visible text names this product Trinity', () => {
  it('templates and user-facing messages read the name from the brand config', () => {
    const hits = []
    for (const f of code) {
      if (NAME_ALLOWLIST.has(f.name)) continue
      const body = f.rel.endsWith('.vue') ? templateOf(withoutComments(f.text)) : withoutComments(f.text)
      for (const re of PRODUCT_NAME_PHRASES) {
        if (f.rel.endsWith('.js') && re.source.startsWith('>')) continue
        const m = body.match(re)
        if (m) hits.push(`${f.rel}: ${m[0].trim()}`)
      }
    }
    expect(hits).toEqual([])
  })
})
