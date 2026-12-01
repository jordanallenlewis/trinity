import { test, expect } from '@playwright/test'
import { clearBrowserGridState } from './helpers/grid-prefs.js'
import { gotoGridWithStandIns } from './helpers/org-stand-ins.js'

/**
 * Arrange: Org chart. Stand-in agents with reports-to tags (the live stack
 * only guarantees `trinity-system`; see helpers/org-stand-ins.js).
 */

const BOSS = 'e2e-chart-boss'
const MID = 'e2e-chart-mid'
const R1 = 'e2e-chart-r1'
const R2 = 'e2e-chart-r2'
const NEW = 'e2e-chart-new'
const NAMES = [BOSS, MID, R1, R2, NEW]
const TAGS = {
  [MID]: [`reports-to-${BOSS}`],
  [R1]: [`reports-to-${MID}`],
  [R2]: [`reports-to-${MID}`],
}

const tile = (page, name) => page.locator(`.gv-tile[data-agent="${name}"]`)
const orgButton = (page) => page.getByRole('button', { name: 'Arrange: Org chart' })
const keepSwitch = (page) => page.getByRole('switch', { name: 'Keep arranged' })
const straightRadio = (page) =>
  page.locator('[data-testid="line-style"] [data-style="straight"]')

/** Tile box once it has stopped moving (arranges animate the tiles). */
async function box(page, name) {
  let last = await tile(page, name).boundingBox()
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(150)
    const now = await tile(page, name).boundingBox()
    if (now.x === last.x && now.y === last.y && now.width === last.width) return now
    last = now
  }
  return last
}

/** Where every stand-in sits relative to the boss, in tile sizes (zoom-proof). */
async function relative(page) {
  const b = await box(page, BOSS)
  const out = {}
  for (const n of NAMES) {
    const t = await box(page, n)
    out[n] = [
      Math.round(((t.x - b.x) / b.width) * 100) / 100,
      Math.round(((t.y - b.y) / b.height) * 100) / 100,
    ]
  }
  return out
}

async function dragTopPort(page, from, to) {
  const t = tile(page, from)
  await t.hover()
  const pb = await t.locator('.gv-handle-top').boundingBox()
  const target = await box(page, to)
  await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 })
  await page.mouse.up()
}

/** Tab until `locator` has focus (keyboard-only reach), at most `max` presses. */
async function tabTo(page, locator, max = 60) {
  for (let i = 0; i < max; i++) {
    if (await locator.evaluate((el) => el === document.activeElement)) return
    await page.keyboard.press('Tab')
  }
  throw new Error('never reached the control by Tab')
}

async function open(page) {
  return gotoGridWithStandIns(page, { names: NAMES, tags: TAGS })
}

test.describe('grid Arrange: Org chart', () => {
  test.beforeEach(async ({ page }) => {
    await clearBrowserGridState(page)
  })

  test('@smoke arranges reports under managers, sets Straight, one Undo restores all', async ({ page }) => {
    await open(page)
    const before = await relative(page)
    await expect(straightRadio(page)).toHaveAttribute('aria-checked', 'false')

    await orgButton(page).click()
    await expect(page.locator('.gv-orgtoast')).toContainText('Arranged as an org chart')
    await expect(straightRadio(page)).toHaveAttribute('aria-checked', 'true')
    await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'false')
    await expect.poll(async () => (await box(page, MID)).y > (await box(page, BOSS)).y).toBe(true)
    await expect.poll(async () => (await box(page, R1)).y > (await box(page, MID)).y).toBe(true)
    await expect.poll(async () => (await box(page, R2)).y > (await box(page, MID)).y).toBe(true)
    expect((await box(page, R1)).y).toBeCloseTo((await box(page, R2)).y, 0)

    await page.locator('.gv-orgtoast .undo').click()
    await expect(straightRadio(page)).toHaveAttribute('aria-checked', 'false')
    await expect(keepSwitch(page)).toHaveCount(0)
    await expect.poll(() => relative(page)).toEqual(before)
  })

  test('Keep arranged re-arranges on a new reporting line; a hand drag turns it off', async ({ page }) => {
    await open(page)
    await orgButton(page).click()
    await keepSwitch(page).click()
    await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'true')

    await dragTopPort(page, NEW, MID)
    await expect.poll(async () => {
      const n = await box(page, NEW)
      const m = await box(page, MID)
      return n.y > m.y
    }).toBe(true)

    const t = await box(page, NEW)
    await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2)
    await page.mouse.down()
    await page.mouse.move(t.x + t.width / 2 + 500, t.y + t.height / 2 + 300, { steps: 8 })
    await page.mouse.up()
    await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'false')
    await expect(page.locator('.gv-orgtoast')).toContainText('Keep arranged turned off')
    await page.locator('.gv-orgtoast .undo').click()
    await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'true')
  })

  test('works from the keyboard alone', async ({ page }) => {
    await open(page)
    // Start on the first control of the cluster, then reach the rest by Tab alone.
    await page.getByRole('button', { name: 'Zones', exact: true }).focus()
    await tabTo(page, orgButton(page))
    await page.keyboard.press('Enter')
    await expect(page.locator('.gv-orgtoast')).toContainText('Arranged as an org chart')
    await expect.poll(async () => (await box(page, R1)).y > (await box(page, MID)).y).toBe(true)
    await tabTo(page, keepSwitch(page))
    await page.keyboard.press('Space')
    await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'true')
    await page.keyboard.press('Space')
    await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'false')
  })

  test('both controls are visible and clickable at 390 px', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await open(page)
    await expect(orgButton(page)).toBeVisible()
    await orgButton(page).click({ trial: true })
    await orgButton(page).click()
    await expect(keepSwitch(page)).toBeVisible()
    await keepSwitch(page).click({ trial: true })
    await keepSwitch(page).click()
    await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'true')
    const fits = await page.evaluate(() => {
      const c = document.querySelector('.gv-orgctl').getBoundingClientRect()
      return c.left >= 0 && c.right <= window.innerWidth
    })
    expect(fits).toBe(true)
  })
})
