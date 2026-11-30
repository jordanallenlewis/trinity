/**
 * Source scanner behind determinityBrandGuard.spec.js (determinity:brand).
 *
 * Reads .vue and .js source without running it and answers two questions:
 *  - which lines use a Trinity logo (an import, a path, the mark component)
 *  - which lines show a person the product name "Trinity" as a word
 *
 * Comments are masked by a small tokenizer that knows strings, template
 * literals and regular expressions, so a "/*" inside "image/*" or a glob never
 * hides the code after it.
 */

/** Spans of comments and of string text in JS source between [start, end). */
export function tokenizeJs(t, start = 0, end = t.length, stopAtBrace = false) {
  const comments = []
  const strings = []
  let i = start
  let depth = 0
  let prev = ''
  const regexOk = () => prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev)
  while (i < end) {
    const c = t[i]
    const n = t[i + 1]
    if (c === '/' && n === '/') {
      const s = i
      while (i < end && t[i] !== '\n') i++
      comments.push([s, i])
      continue
    }
    if (c === '/' && n === '*') {
      const s = i
      const e = t.indexOf('*/', i + 2)
      i = e < 0 || e >= end ? end : e + 2
      comments.push([s, i])
      continue
    }
    if (c === "'" || c === '"') {
      const s = i + 1
      i++
      while (i < end && t[i] !== c && t[i] !== '\n') {
        if (t[i] === '\\') i++
        i++
      }
      strings.push([s, i])
      i++
      prev = 'a'
      continue
    }
    if (c === '`') {
      i++
      let s = i
      while (i < end && t[i] !== '`') {
        if (t[i] === '\\') {
          i += 2
          continue
        }
        if (t[i] === '$' && t[i + 1] === '{') {
          strings.push([s, i])
          const r = tokenizeJs(t, i + 2, end, true)
          comments.push(...r.comments)
          strings.push(...r.strings)
          i = r.next
          s = i
          continue
        }
        i++
      }
      strings.push([s, i])
      i++
      prev = 'a'
      continue
    }
    if (c === '/' && regexOk()) {
      let j = i + 1
      let inClass = false
      while (j < end && t[j] !== '\n' && (inClass || t[j] !== '/')) {
        if (t[j] === '\\') j++
        else if (t[j] === '[') inClass = true
        else if (t[j] === ']') inClass = false
        j++
      }
      if (t[j] === '/') {
        i = j + 1
        while (/[a-z]/.test(t[i] || '')) i++
        prev = 'a'
        continue
      }
    }
    if (stopAtBrace) {
      if (c === '{') depth++
      else if (c === '}') {
        if (depth === 0) return { comments, strings, next: i + 1 }
        depth--
      }
    }
    if (!/\s/.test(c)) prev = c
    i++
  }
  return { comments, strings, next: i }
}

function blocks(text, tag) {
  const out = []
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'g')
  let m
  while ((m = re.exec(text))) {
    const a = m.index + m[0].indexOf('>') + 1
    out.push([a, a + m[1].length])
  }
  return out
}

/** The span of the template block: first `<template>` to last `</template>`. */
function templateSpan(text) {
  const open = text.search(/^<template\b[^>]*>/m)
  if (open < 0) return null
  const close = text.lastIndexOf('</template>')
  if (close < open) return null
  const a = open + text.slice(open).indexOf('>') + 1
  return [a, close]
}

/** Comment spans, string spans and the region names are read from. */
export function analyse(rel, text) {
  if (rel.endsWith('.js')) {
    const r = tokenizeJs(text)
    return { comments: r.comments, strings: r.strings, templates: [] }
  }
  const comments = []
  const strings = []
  const scripts = blocks(text, 'script')
  const styles = blocks(text, 'style')
  for (const [a, b] of scripts) {
    const r = tokenizeJs(text, a, b)
    comments.push(...r.comments)
    strings.push(...r.strings)
  }
  for (const [a, b] of styles) {
    const re = /\/\*[\s\S]*?\*\//g
    const seg = text.slice(a, b)
    let m
    while ((m = re.exec(seg))) comments.push([a + m.index, a + m.index + m[0].length])
  }
  const tpl = templateSpan(text)
  const templates = []
  if (tpl) {
    const re = /<!--[\s\S]*?-->/g
    const seg = text.slice(tpl[0], tpl[1])
    let m
    while ((m = re.exec(seg))) comments.push([tpl[0] + m.index, tpl[0] + m.index + m[0].length])
    templates.push(tpl)
  }
  return { comments, strings, templates }
}

/** `text` with every comment span blanked (newlines kept, so lines still line up). */
export function maskSpans(text, spans) {
  const chars = text.split('')
  for (const [a, b] of spans) for (let i = a; i < b; i++) if (chars[i] !== '\n') chars[i] = ' '
  return chars.join('')
}

export function commentChars(rel, text) {
  return analyse(rel, text).comments.reduce((n, [a, b]) => n + (b - a), 0)
}

function lineAt(text, off) {
  const ls = text.lastIndexOf('\n', off - 1) + 1
  let le = text.indexOf('\n', off)
  if (le < 0) le = text.length
  return { no: text.slice(0, off).split('\n').length, text: text.slice(ls, le).trim() }
}

// The logo artwork and the old mobile Trinity icons.
export const LOGO_USE = /trinity-logo|trinity-mobile|apple-touch-icon-mobile|\bTrinityMark\b/

/** Lines in code (comments removed) that draw or load a Trinity logo. */
export function logoHits(rel, text) {
  const masked = maskSpans(text, analyse(rel, text).comments)
  const hits = []
  const re = new RegExp(LOGO_USE.source, 'g')
  let m
  while ((m = re.exec(masked))) hits.push(lineAt(text, m.index))
  return dedupeLines(hits)
}

// "Trinity" where it names a technical thing and not this product. A hit is
// allowed only when the word sits inside one of these.
export const TECHNICAL = [
  /\bTrinity (?:MCP|access key|agents?|tools?|Enterprise)\b/g,
  /\bTrinity instances\b/g,
  /\bTrinity's own (?:MCP )?tools\b/g,
  /\b(?:another|peer|other) Trinity\b/g,
  /\bthe Trinity at\b/g,
  /\bPowered by Trinity\b/g,
  /\bTrinity-ready\b/g,
  /\bX-Trinity-[A-Za-z-]+/g,
  // The platform server's own address, named in admin channel setup copy.
  /\bto Trinity over the internet, so Trinity needs a public HTTPS address\b/g,
  /\bTrinity's Public URL is set\b/g,
]

function allowedSpans(s) {
  const spans = []
  for (const re of TECHNICAL) {
    const r = new RegExp(re.source, 'g')
    let m
    while ((m = r.exec(s))) spans.push([m.index, m.index + m[0].length])
  }
  return spans
}

function dedupeLines(hits) {
  const seen = new Set()
  return hits.filter((h) => (seen.has(h.no) ? false : seen.add(h.no)))
}

/**
 * Lines with the word Trinity in text a person reads: the template of a .vue
 * file and the string literals of its script block, and the string literals of
 * a .js file. Technical uses (TECHNICAL) are skipped.
 */
export function nameHits(rel, text) {
  const { comments, strings, templates } = analyse(rel, text)
  const regions = [...strings]
  for (const [a, b] of templates) {
    // The template minus its comments, as separate regions.
    let p = a
    for (const [ca, cb] of comments.filter(([x]) => x >= a && x < b).sort((x, y) => x[0] - y[0])) {
      regions.push([p, ca])
      p = cb
    }
    regions.push([p, b])
  }
  const hits = []
  for (const [a, b] of regions) {
    const seg = text.slice(a, b)
    const ok = allowedSpans(seg)
    const re = /\bTrinity\b/g
    let m
    while ((m = re.exec(seg))) {
      if (ok.some(([x, y]) => m.index >= x && m.index < y)) continue
      hits.push(lineAt(text, a + m.index))
    }
  }
  return dedupeLines(hits.sort((x, y) => x.no - y.no))
}
