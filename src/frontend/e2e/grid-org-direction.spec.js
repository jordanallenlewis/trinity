import { test, expect } from '@playwright/test'
import { clearBrowserGridState, resetServerGridPrefs } from './helpers/grid-prefs.js'

/**
 * Grid reporting lines point report -> manager (the head sits on the manager).
 *
 * A live stack only guarantees `trinity-system`, and a reporting line needs
 * two tiles. So the roster response is extended in the browser with two
 * stand-in agents and their tag writes are answered locally: the spec drives
 * the real gestures and reads the real tag PUT the app sends, while nothing is
 * written to the live fleet (so there is nothing to clean up; the grid prefs
 * are reset like every other grid spec).
 */

const BOSS = 'e2e-direction-boss'
const REP = 'e2e-direction-rep'

async function gotoGridWithStandIns(page) {
  const writes = []
  const tags = { [BOSS]: [], [REP]: [] }

  await page.route(/\/api\/agents(\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const res = await route.fetch()
    const roster = await res.json()
    const base = roster.find((a) => a.name === 'trinity-system') || roster[0]
    const standIn = (name) => ({
      ...base,
      name,
      label: null,
      is_system: false,
      status: 'stopped',
      tags: tags[name],
    })
    await route.fulfill({
      response: res,
      json: [...roster.filter((a) => a.name !== BOSS && a.name !== REP), standIn(BOSS), standIn(REP)],
    })
  })
  await page.route(/\/api\/agents\/e2e-direction-[a-z]+\/tags$/, async (route) => {
    const req = route.request()
    if (req.method() !== 'PUT') return route.continue()
    const name = req.url().split('/api/agents/')[1].split('/')[0]
    const body = req.postDataJSON()
    writes.push({ name, tags: body.tags })
    tags[name] = body.tags
    await route.fulfill({ json: { tags: body.tags } })
  })

  await page.goto('/')
  await resetServerGridPrefs(page)
  await page.getByRole('button', { name: 'grid', exact: true }).click()
  await expect(page.locator('.fleet-canvas')).toBeVisible()
  await expect(page.locator(`.gv-tile[data-agent="${BOSS}"]`)).toBeVisible({ timeout: 15000 })
  await expect(page.locator(`.gv-tile[data-agent="${REP}"]`)).toBeVisible()
  return { writes, tags }
}

/** Centre of a tile in viewport coordinates. */
async function centre(page, name) {
  const box = await page.locator(`.gv-tile[data-agent="${name}"]`).boundingBox()
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box }
}

/** Drag the bottom port of `from` onto the middle of `to`. */
async function dragBottomPort(page, from, to) {
  const tile = page.locator(`.gv-tile[data-agent="${from}"]`)
  await tile.hover()
  const port = tile.locator('.gv-handle:not(.gv-handle-top)')
  const pb = await port.boundingBox()
  const target = await centre(page, to)
  await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x, target.y, { steps: 12 })
  await page.mouse.up()
}

/** Drag the top port of `from` onto the middle of `to`. */
async function dragTopPort(page, from, to) {
  const tile = page.locator(`.gv-tile[data-agent="${from}"]`)
  await tile.hover()
  const port = tile.locator('.gv-handle-top')
  const pb = await port.boundingBox()
  const target = await centre(page, to)
  await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x, target.y, { steps: 12 })
  // The live pill names the relationship before the drop.
  await expect(page.locator('.gv-connectpill')).toHaveText(`${from} will report to ${to}`)
  await page.mouse.up()
}

/** World-space centre of the arrowhead polygon and of the wire's two ends. */
async function wireGeometry(page) {
  return page.evaluate(() => {
    const ah = document.querySelector('.gv-wire:not(.adding) .gv-wire-ah')
    const line = document.querySelector('.gv-wire:not(.adding) .gv-wire-line')
    const r = (el) => el.getBoundingClientRect()
    const a = r(ah)
    const l = line.getTotalLength()
    const svg = line.ownerSVGElement
    const toClient = (pt) => {
      const m = line.getScreenCTM()
      return { x: m.a * pt.x + m.c * pt.y + m.e, y: m.b * pt.x + m.d * pt.y + m.f }
    }
    return {
      head: { x: a.x + a.width / 2, y: a.y + a.height / 2 },
      start: toClient(line.getPointAtLength(0)),
      end: toClient(line.getPointAtLength(l)),
      hasSvg: !!svg,
    }
  })
}

test.describe('grid reporting line direction', () => {
  test.beforeEach(async ({ page }) => {
    await clearBrowserGridState(page)
  })

  test('@smoke legend says the arrow points report to manager', async ({ page }) => {
    await gotoGridWithStandIns(page)
    const legend = page.locator('.gv-legend .lrep')
    await expect(legend).toBeVisible()
    await expect(legend).toHaveAttribute('title', 'Reporting line (report → manager)')
    await expect(legend).toContainText('Reports to')
    await expect(legend).toContainText('Arrow points from the report to its manager')
    await expect(legend).not.toContainText('manager → report')
  })

  test('a drawn wire carries its arrowhead at the manager end', async ({ page }) => {
    const { writes } = await gotoGridWithStandIns(page)
    // Bottom port on the manager, drop on the report: REP reports to BOSS.
    await dragBottomPort(page, BOSS, REP)
    await expect.poll(() => writes.length).toBe(1)
    expect(writes[0]).toEqual({ name: REP, tags: [`reports-to-${BOSS}`] })

    await expect(page.locator('.gv-wire .gv-wire-line')).toHaveCount(1)
    const g = await wireGeometry(page)
    const boss = await centre(page, BOSS)
    const rep = await centre(page, REP)
    const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y)
    // The head is nearer the manager tile than the report tile...
    expect(dist(g.head, boss)).toBeLessThan(dist(g.head, rep))
    // ...and the wire runs report -> manager (it ENDS at the head).
    expect(dist(g.end, g.head)).toBeLessThan(dist(g.start, g.head))
    expect(dist(g.start, rep)).toBeLessThan(dist(g.start, boss))
  })

  test('hovering a wire names the line report to manager', async ({ page }) => {
    await gotoGridWithStandIns(page)
    await dragBottomPort(page, BOSS, REP)
    const hit = page.locator('.gv-wire .gv-wire-hit').first()
    await expect(hit).toBeAttached()
    const mid = await hit.evaluate((el) => {
      const p = el.getPointAtLength(el.getTotalLength() / 2)
      const m = el.getScreenCTM()
      return { x: m.a * p.x + m.c * p.y + m.e, y: m.b * p.x + m.d * p.y + m.f }
    })
    await page.mouse.move(mid.x, mid.y)
    await expect(page.locator('.gv-edgechip')).toContainText(`${REP} → ${BOSS}`)
  })

  test('top port ("Reports to…"): the dragged tile gets the dropped tile as its manager', async ({
    page,
  }) => {
    const { writes } = await gotoGridWithStandIns(page)
    await dragTopPort(page, REP, BOSS)
    await expect.poll(() => writes.length).toBe(1)
    // The write lands on the SOURCE (the report), naming the drop target as manager.
    expect(writes[0]).toEqual({ name: REP, tags: [`reports-to-${BOSS}`] })
    await expect(page.locator('.gv-orgtoast .msg')).toContainText(`${REP} now reports to ${BOSS}`)
    // Same wire as the bottom port draws: head on the manager.
    await expect(page.locator('.gv-wire .gv-wire-line')).toHaveCount(1)
    const g = await wireGeometry(page)
    const boss = await centre(page, BOSS)
    const rep = await centre(page, REP)
    const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y)
    expect(dist(g.head, boss)).toBeLessThan(dist(g.head, rep))
  })

  test('bottom port ("Add a report…") still sets the dropped tile\'s manager to the source', async ({
    page,
  }) => {
    const { writes } = await gotoGridWithStandIns(page)
    await dragBottomPort(page, BOSS, REP)
    await expect.poll(() => writes.length).toBe(1)
    expect(writes[0].name).toBe(REP)
    expect(writes[0].tags).toEqual([`reports-to-${BOSS}`])
  })

  test('dropping a port on its own tile writes nothing', async ({ page }) => {
    const { writes } = await gotoGridWithStandIns(page)
    const tile = page.locator(`.gv-tile[data-agent="${REP}"]`)
    await tile.hover()
    const pb = await tile.locator('.gv-handle-top').boundingBox()
    const own = await centre(page, REP)
    await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2)
    await page.mouse.down()
    await page.mouse.move(own.x, own.y, { steps: 6 })
    await expect(page.locator('.gv-connectpill')).toHaveCount(0)
    await page.mouse.up()
    await page.waitForTimeout(300)
    expect(writes).toHaveLength(0)
  })

  test('both ports are labelled buttons and work from the keyboard', async ({ page }) => {
    const { writes } = await gotoGridWithStandIns(page)
    const top = page.getByRole('button', { name: new RegExp(`^Reports to… \\(choose the manager of ${REP}\\)`) })
    const bottom = page.getByRole('button', { name: new RegExp(`^Add a report… \\(choose an agent that reports to ${BOSS}\\)`) })
    await expect(top).toHaveCount(1)
    await expect(bottom).toHaveCount(1)

    await top.focus()
    await expect(top).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(top).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.gv-keyconnect')).toContainText(`Choose who ${REP} reports to`)
    // Escape cancels without writing.
    await page.keyboard.press('Escape')
    await expect(page.locator('.gv-keyconnect')).toHaveCount(0)
    expect(writes).toHaveLength(0)

    // Arm again with Space, move focus to the manager tile and press Enter.
    await top.focus()
    await page.keyboard.press('Space')
    await page.locator(`.gv-tile[data-agent="${BOSS}"]`).focus()
    await page.keyboard.press('Enter')
    await expect.poll(() => writes.length).toBe(1)
    expect(writes[0]).toEqual({ name: REP, tags: [`reports-to-${BOSS}`] })
    await expect(page.locator('.gv-keyconnect')).toHaveCount(0)
  })

  test('ports stay reachable on a 390px viewport', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 })
    await gotoGridWithStandIns(page)
    const tile = page.locator(`.gv-tile[data-agent="${REP}"]`)
    await tile.scrollIntoViewIfNeeded()
    for (const cls of ['.gv-handle-top', '.gv-handle-bottom']) {
      await tile.locator(cls).focus()
      await expect(tile.locator(cls)).toHaveCSS('opacity', '1')
      const b = await tile.locator(cls).boundingBox()
      expect(b.width).toBeGreaterThan(0)
    }
  })

  test('reduced motion: the ports do not animate', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await gotoGridWithStandIns(page)
    const port = page.locator(`.gv-tile[data-agent="${REP}"] .gv-handle-top`)
    await expect(port).toHaveCSS('transition-duration', '0s')
  })
})
