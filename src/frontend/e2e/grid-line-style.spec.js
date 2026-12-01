import { test, expect } from '@playwright/test'
import { clearBrowserGridState, readServerPref } from './helpers/grid-prefs.js'
import { gotoGridWithStandIns } from './helpers/org-stand-ins.js'

/**
 * Per-user reporting-line style: Curved (default) / Straight / Direct.
 *
 * Two stand-in agents (see helpers/org-stand-ins.js) with a reports-to tag
 * seeded so a wire exists. The spec reads the drawn path and arrowhead from
 * the SVG, so it checks what a user sees, not the helper that produced it.
 */

const BOSS = 'e2e-style-boss'
const REP = 'e2e-style-rep'

// Only this spec's own line: a live fleet may carry other reporting lines.
const OWN_WIRE = `.gv-wire[data-edge="${REP}→${BOSS}"]`

async function openGrid(page) {
  return gotoGridWithStandIns(page, { names: [BOSS, REP], tags: { [REP]: [`reports-to-${BOSS}`] } })
}

const radio = (page, style) => page.locator(`.gv-linestyle [role="radio"][data-style="${style}"]`)

/** The first wire's path data, its end point, and the arrowhead's tip and direction (SVG user space). */
async function wire(page) {
  return page.evaluate((sel) => {
    const g = document.querySelector(sel)
    const line = g.querySelector('.gv-wire-line')
    const ah = g.querySelector('.gv-wire-ah')
    const end = line.getPointAtLength(line.getTotalLength())
    const before = line.getPointAtLength(Math.max(0, line.getTotalLength() - 4))
    const n = ah.getAttribute('d').match(/-?\d+(\.\d+)?/g).map(Number)
    const base = { x: (n[2] + n[4]) / 2, y: (n[3] + n[5]) / 2 }
    return {
      d: line.getAttribute('d'),
      hit: g.querySelector('.gv-wire-hit').getAttribute('d'),
      end: { x: end.x, y: end.y },
      tip: { x: n[0], y: n[1] },
      headDir: Math.atan2(n[1] - base.y, n[0] - base.x),
      pathDir: Math.atan2(end.y - before.y, end.x - before.x),
    }
  }, OWN_WIRE)
}

/**
 * A viewport point on the wire's click area that the pointer actually reaches
 * (tiles paint above the wires, so a point under a tile would not count). The
 * point is the one nearest the path's middle that hits the wire.
 */
async function pointOnWire(page) {
  const pt = await page.evaluate((sel) => {
    const el = document.querySelector(`${sel} .gv-wire-hit`)
    const len = el.getTotalLength()
    const m = el.getScreenCTM()
    const order = []
    for (let i = 0; i <= 60; i++) order.push(0.5 + (i % 2 ? 1 : -1) * Math.ceil(i / 2) / 60)
    for (const f of order) {
      if (f < 0.02 || f > 0.98) continue
      const p = el.getPointAtLength(len * f)
      const x = m.a * p.x + m.c * p.y + m.e
      const y = m.b * p.x + m.d * p.y + m.f
      if (document.elementFromPoint(x, y) === el) return { x, y }
    }
    return null
  }, OWN_WIRE)
  expect(pt, 'some part of the click area is reachable').not.toBeNull()
  return pt
}

async function pick(page, style) {
  await radio(page, style).click()
  await expect(radio(page, style)).toHaveAttribute('aria-checked', 'true')
}

function expectHeadOnManagerEnd(w) {
  // The tip is where the path ends, and the head points along the final segment.
  expect(Math.hypot(w.tip.x - w.end.x, w.tip.y - w.end.y)).toBeLessThan(0.75)
  const diff = Math.abs(Math.atan2(Math.sin(w.headDir - w.pathDir), Math.cos(w.headDir - w.pathDir)))
  expect(diff).toBeLessThan(0.2)
}

test.describe('grid line style', () => {
  test.beforeEach(async ({ page }) => {
    await clearBrowserGridState(page)
  })

  test('@smoke the control is a labelled radio group, curved by default', async ({ page }) => {
    await openGrid(page)
    const group = page.getByRole('radiogroup', { name: 'Line style' })
    await expect(group).toBeVisible()
    await expect(group.getByRole('radio')).toHaveCount(3)
    await expect(group.getByRole('radio', { name: 'Curved' })).toBeChecked()
    await expect(group.getByRole('radio', { name: 'Straight' })).not.toBeChecked()
    expect((await wire(page)).d).toContain(' C ')
    await expect(page.locator('.gv-legend .lrep svg')).toHaveAttribute('data-style', 'curved')
  })

  test('each style draws its own path shape with the head on the manager end', async ({ page }) => {
    await openGrid(page)
    await expect(page.locator(`${OWN_WIRE} .gv-wire-line`)).toHaveCount(1)

    await pick(page, 'straight')
    let w = await wire(page)
    expect(w.d).toMatch(/^M [\d. -]+( [HV] [\d. -]+)+$/) // only M, H and V
    expect(w.d).not.toMatch(/[CLQ]/)
    expectHeadOnManagerEnd(w)
    // axis-aligned arrival: 0, 90, 180 or -90 degrees
    expect(Math.abs(Math.sin(w.headDir * 2))).toBeLessThan(0.01)
    await expect(page.locator('.gv-legend .lrep svg')).toHaveAttribute('data-style', 'straight')

    await pick(page, 'direct')
    w = await wire(page)
    expect(w.d).toMatch(/^M [\d. -]+ L [\d. -]+$/)
    expectHeadOnManagerEnd(w)
    await expect(page.locator('.gv-legend .lrep svg')).toHaveAttribute('data-style', 'direct')

    await pick(page, 'curved')
    w = await wire(page)
    expect(w.d).toContain(' C ')
    expectHeadOnManagerEnd(w)
  })

  test('the hover chip and click-to-remove follow the drawn path in every style', async ({ page }) => {
    const { writes } = await openGrid(page)
    for (const style of ['straight', 'direct', 'curved']) {
      await pick(page, style)
      const pt = await pointOnWire(page)
      await page.mouse.move(pt.x, pt.y)
      await expect(page.locator('.gv-edgechip')).toContainText(`${REP} → ${BOSS}`)
    }
    // Remove it in the last style used: the click lands on the path.
    const pt = await pointOnWire(page)
    await page.mouse.click(pt.x, pt.y)
    await expect.poll(() => writes.length).toBe(1)
    expect(writes[0]).toEqual({ name: REP, tags: [] })
    await expect(page.locator(OWN_WIRE)).toHaveCount(0)
  })

  test('the connect draft uses the selected style', async ({ page }) => {
    await gotoGridWithStandIns(page, { names: [BOSS, REP] })
    await pick(page, 'straight')
    const tile = page.locator(`.gv-tile[data-agent="${REP}"]`)
    await tile.hover()
    const pb = await tile.locator('.gv-handle-top').boundingBox()
    const target = await page.locator(`.gv-tile[data-agent="${BOSS}"]`).boundingBox()
    await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2)
    await page.mouse.down()
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 })
    const d = await page.locator('.gv-wire-line.adding').getAttribute('d')
    expect(d).toMatch(/^M [\d. -]+( [HV] [\d. -]+)+$/)
    await page.mouse.up()
  })

  test('keyboard: arrows move and select, the choice survives a reload', async ({ page }) => {
    await openGrid(page)
    await radio(page, 'curved').focus()
    await page.keyboard.press('ArrowRight')
    await expect(radio(page, 'straight')).toBeChecked()
    await expect(radio(page, 'straight')).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(radio(page, 'direct')).toBeChecked()
    await page.keyboard.press('ArrowLeft')
    await expect(radio(page, 'straight')).toBeChecked()

    // Let the debounced server save go out, then reload (route stubs persist).
    await expect
      .poll(async () => (await readServerPref(page, 'grid_org'))?.value?.lineStyle)
      .toBe('straight')
    await page.reload()
    await page.getByRole('button', { name: 'grid', exact: true }).click()
    await expect(radio(page, 'straight')).toBeChecked()
    const w = await wire(page)
    expect(w.d).not.toMatch(/[CL]/)
  })

  test('layout holds at a phone width', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 })
    await openGrid(page)
    const box = await page.locator('.gv-orgctl').boundingBox()
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    for (const style of ['curved', 'straight', 'direct']) {
      const b = await radio(page, style).boundingBox()
      expect(b.x).toBeGreaterThanOrEqual(0)
      expect(b.x + b.width).toBeLessThanOrEqual(390)
    }
  })
})
