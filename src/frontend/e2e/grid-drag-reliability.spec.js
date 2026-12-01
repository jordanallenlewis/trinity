import { test, expect } from '@playwright/test'
import { clearBrowserGridState, resetServerGridPrefs } from './helpers/grid-prefs.js'

/**
 * Grid drag gestures must always end cleanly.
 *
 * Every gesture (tile move, canvas pan, department block move, reporting-line
 * connect) has to finish or roll back on EVERY way a pointer can leave it:
 * pointercancel (a touch the browser takes over), the window losing focus, and
 * Escape. A gesture left half-open leaves a stuck draft line, a dragging block
 * or a tile that follows the pointer with no button held.
 *
 * Runs against a live stack — `trinity-system` always exists, so no fixtures.
 */

test.use({ hasTouch: true })

async function gotoGrid(page) {
  await page.goto('/')
  await resetServerGridPrefs(page)
  await page.getByRole('button', { name: 'grid', exact: true }).click()
  await expect(page.locator('.fleet-canvas')).toBeVisible()
  await expect(page.locator('.gv-tile').first()).toBeVisible({ timeout: 15000 })
}

const center = async (loc) => {
  const b = await loc.boundingBox()
  return [b.x + b.width / 2, b.y + b.height / 2]
}

// Real touch input through the browser's own input pipeline.
async function touchPad(page) {
  const cdp = await page.context().newCDPSession(page)
  const send = (type, points) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: points.map(([x, y, id = 0]) => ({ x, y, id })),
    })
  return {
    start: (x, y, id) => send('touchStart', [[x, y, id]]),
    move: (x, y, id) => send('touchMove', [[x, y, id]]),
    cancel: () => send('touchCancel', []),
    end: () => send('touchEnd', []),
  }
}

const loseFocus = (page) => page.evaluate(() => window.dispatchEvent(new Event('blur')))

test.describe('grid drag gestures end cleanly', () => {
  test.beforeEach(async ({ page }) => {
    await clearBrowserGridState(page)
  })

  test.describe('connect drag from a tile port', () => {
    async function beginConnect(page) {
      await gotoGrid(page)
      const handle = page.locator('.gv-handle').first()
      await expect(handle).toBeAttached()
      const [x, y] = await center(handle)
      return { x, y }
    }
    const draft = (page) => page.locator('.gv-wire-line.adding')

    test('@smoke window blur mid-drag removes the draft line', async ({ page }) => {
      const { x, y } = await beginConnect(page)
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 50, y + 80, { steps: 4 })
      await expect(draft(page)).toHaveCount(1)
      await loseFocus(page)
      await expect(draft(page)).toHaveCount(0)
      await page.mouse.up()
    })

    test('@smoke Escape mid-drag removes the draft line', async ({ page }) => {
      const { x, y } = await beginConnect(page)
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 50, y + 80, { steps: 4 })
      await expect(draft(page)).toHaveCount(1)
      await page.keyboard.press('Escape')
      await expect(draft(page)).toHaveCount(0)
      await page.mouse.up()
    })

    test('@smoke a cancelled touch removes the draft line', async ({ page }) => {
      const { x, y } = await beginConnect(page)
      const touch = await touchPad(page)
      await touch.start(x, y)
      for (let i = 1; i <= 4; i++) await touch.move(x + 10 * i, y + 20 * i)
      await expect(draft(page)).toHaveCount(1)
      await touch.cancel()
      await expect(draft(page)).toHaveCount(0)
    })
  })
})
