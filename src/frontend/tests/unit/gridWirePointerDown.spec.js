import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * @source-text-pin: FleetGrid has no mountable harness in unit tests (it needs
 * the grid store, layout and pointer capture); the call order inside one
 * handler is what this pins, and the e2e in grid-org-chart.spec.js proves the
 * behaviour on a live page.
 *
 * Reads FleetGrid.vue: no pointerdown (any button, any pointer, during a tile
 * drag or a pan) may reach a return before it drops the line an earlier press
 * kept.
 */
const src = readFileSync(fileURLToPath(new URL('../../src/components/FleetGrid.vue', import.meta.url)), 'utf8')
const body = src.slice(src.indexOf('function onCanvasPointerDown(e) {'), src.indexOf('function beginPan(e)'))

describe('the canvas pointerdown', () => {
  it('drops a kept line before any early return', () => {
    const reset = body.indexOf('wire.reset()')
    const firstReturn = body.indexOf('return')
    expect(reset).toBeGreaterThan(-1)
    expect(reset).toBeLessThan(firstReturn)
  })

  it('does not start a press or a pan for a non-primary button', () => {
    expect(body.indexOf('if (e.button > 0) return')).toBeLessThan(body.indexOf('wire.begin('))
    expect(body.indexOf('if (e.button > 0) return')).toBeLessThan(body.indexOf('beginPan(e)'))
  })

  it('keeps the pressed hit element with the press', () => {
    expect(body).toMatch(/wire\.begin\([^\n]*, hit\)/)
  })
})
