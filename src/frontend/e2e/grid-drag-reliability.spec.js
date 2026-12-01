import { test, expect } from '@playwright/test'
import { clearBrowserGridState, resetServerGridPrefs } from './helpers/grid-prefs.js'
import { gotoGridWithStandIns } from './helpers/org-stand-ins.js'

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
    raw: send,
    cancel: () => send('touchCancel', []),
    end: () => send('touchEnd', []),
  }
}

async function setTags(page, agent, tags) {
  const status = await page.evaluate(
    async ([name, tagList]) => {
      const res = await fetch(`/api/agents/${name}/tags`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${localStorage.getItem('token')}`,
        },
        body: JSON.stringify({ tags: tagList }),
      })
      return res.status
    },
    [agent, tags]
  )
  expect(status).toBe(200)
}

async function getTags(page, agent) {
  return page.evaluate(async (name) => {
    const res = await fetch(`/api/agents/${name}/tags`, {
      headers: { Authorization: `Bearer ${localStorage.getItem('token')}` },
    })
    if (!res.ok) return []
    return (await res.json()).tags || []
  }, agent)
}

const tileTransform = (page, name) =>
  page.locator(`.gv-tile[data-agent="${name}"]`).evaluate((el) => el.style.transform)

// Position of every tile, by agent name.
const allTransforms = (page) =>
  page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll('.gv-tile')].map((t) => [t.dataset.agent, t.style.transform])
    )
  )

// The block under the pointer is whichever zone header is on top there: a
// department whose tiles sit inside another department's frame can lose
// the press to it. Read what actually moves, not a tile we assume moves.
async function pressedBlock(page, before) {
  await expect(page.locator('.gv-tile.blockdrag').first()).toBeVisible()
  const names = await page
    .locator('.gv-tile.blockdrag')
    .evaluateAll((els) => els.map((el) => el.dataset.agent))
  return { names, home: Object.fromEntries(names.map((n) => [n, before[n]])) }
}
const blockAt = async (page, names) => {
  const now = await allTransforms(page)
  return Object.fromEntries(names.map((n) => [n, now[n]]))
}

const world = (page) =>
  page.locator('.gv-world').evaluate((el) => {
    const m = (el.style.transform || '').match(
      /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([-\d.]+)\)/
    )
    return m ? { x: +m[1], y: +m[2], z: +m[3] } : null
  })

// Well away from tiles, legend and controls.
async function emptyPoint(page) {
  const box = await page.locator('.fleet-canvas').boundingBox()
  return [box.x + box.width - 60, box.y + box.height - 90]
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

  test.describe('department block move (zone header)', () => {
    let priorTags = null

    test.afterEach(async ({ page }) => {
      if (priorTags !== null) await setTags(page, 'trinity-system', priorTags)
      priorTags = null
    })

    async function beginBlockMove(page, { touch = false, tall = false } = {}) {
      // A tall viewport leaves empty rows below the fleet to drop into.
      if (tall) await page.setViewportSize({ width: 1280, height: 2400 })
      await gotoGrid(page)
      priorTags = await getTags(page, 'trinity-system')
      await setTags(page, 'trinity-system', ['dept-e2e-drag'])
      const head = page.locator('.gv-zone', { hasText: 'e2e-drag' }).locator('.gv-zonehead')
      await expect(head).toBeVisible({ timeout: 15000 })
      // Zoom in around the header: at the fitted zoom it is a few pixels tall
      // and a finger lands on the tile beside it instead.
      const [hx, hy] = await center(head)
      await page.mouse.move(hx, hy)
      await page.mouse.wheel(0, -500)
      await page.waitForTimeout(200)
      const [x, y] = await center(head)
      const before = await allTransforms(page)
      if (touch) {
        const pad = await touchPad(page)
        await pad.start(x, y)
        for (let i = 1; i <= 5; i++) await pad.move(x + 20 * i, y)
        return { pad, ...(await pressedBlock(page, before)) }
      }
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 100, y, { steps: 5 })
      return { x, y, ...(await pressedBlock(page, before)) }
    }
    const dragging = (page) => page.locator('.gv-zone.blockdragging')

    test('@smoke window blur mid-drag puts the block back', async ({ page }) => {
      const { names, home } = await beginBlockMove(page)
      await expect(dragging(page)).toHaveCount(1)
      await loseFocus(page)
      await expect(dragging(page)).toHaveCount(0)
      await page.mouse.up()
      expect(await blockAt(page, names)).toEqual(home)
    })

    test('@smoke Escape mid-drag puts the block back', async ({ page }) => {
      const { names, home } = await beginBlockMove(page)
      await expect(dragging(page)).toHaveCount(1)
      await page.keyboard.press('Escape')
      await expect(dragging(page)).toHaveCount(0)
      await page.mouse.up()
      expect(await blockAt(page, names)).toEqual(home)
    })

    test('releasing the pointer still commits the block move', async ({ page }) => {
      const { names, home, x, y } = await beginBlockMove(page, { tall: true })
      await page.mouse.move(x, y + 1500, { steps: 10 })
      await page.mouse.up()
      await expect
        .poll(() => blockAt(page, names), { timeout: 5000 })
        .not.toEqual(home)
    })

    test('@smoke a cancelled touch puts the block back', async ({ page }) => {
      const { pad, names, home } = await beginBlockMove(page, { touch: true })
      await expect(dragging(page)).toHaveCount(1)
      await pad.cancel()
      await expect(dragging(page)).toHaveCount(0)
      expect(await blockAt(page, names)).toEqual(home)
    })
  })

  test.describe('secondary mouse button', () => {
    let priorTags = null

    test.afterEach(async ({ page }) => {
      if (priorTags !== null) await setTags(page, 'trinity-system', priorTags)
      priorTags = null
    })

    test('@smoke a right-button press on a zone header does not start a block move', async ({
      page,
    }) => {
      await gotoGrid(page)
      priorTags = await getTags(page, 'trinity-system')
      await setTags(page, 'trinity-system', ['dept-e2e-drag'])
      const head = page.locator('.gv-zone', { hasText: 'e2e-drag' }).locator('.gv-zonehead')
      await expect(head).toBeVisible({ timeout: 15000 })
      const [hx, hy] = await center(head)
      await page.mouse.move(hx, hy)
      await page.mouse.wheel(0, -500)
      await page.waitForTimeout(200)
      const [x, y] = await center(head)
      await page.mouse.move(x, y)
      await page.mouse.down({ button: 'right' })
      await page.mouse.move(x + 100, y, { steps: 5 })
      await expect(page.locator('.gv-zone.blockdragging')).toHaveCount(0)
      await page.mouse.up({ button: 'right' })
    })

    test('@smoke a press 9px above a tile starts no connect', async ({
      page,
    }) => {
      await gotoGrid(page)
      priorTags = await getTags(page, 'trinity-system')
      await setTags(page, 'trinity-system', ['dept-e2e-drag'])
      const head = page.locator('.gv-zone', { hasText: 'e2e-drag' }).locator('.gv-zonehead')
      await expect(head).toBeVisible({ timeout: 15000 })
      const [hx, hy] = await center(head)
      await page.mouse.move(hx, hy)
      await page.mouse.wheel(0, -500)
      await page.waitForTimeout(200)
      const tile = await page.locator('.gv-tile[data-agent="trinity-system"]').boundingBox()
      const x = tile.x + tile.width / 2
      // 9 css px above the tile, whatever the zoom: outside the 14px port.
      const y = tile.y - 9 * (await world(page)).z
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 100, y, { steps: 5 })
      await expect(page.locator('.gv-wire-line.adding')).toHaveCount(0)
      await page.mouse.up()
    })

    test('the keyboard connect hint is announced through a live region that is always mounted', async ({
      page,
    }) => {
      await gotoGrid(page)
      const live = page.locator('.gv-keyconnect-live')
      await expect(live).toHaveAttribute('role', 'status')
      await expect(live).toHaveText('')
      const handle = page.locator('.gv-handle-top').first()
      await handle.focus()
      await page.keyboard.press('Enter')
      await expect(live).not.toHaveText('')
      await expect(live.locator('.gv-keyconnect')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(live).toHaveText('')
    })

    test('@smoke a right-button press on a tile port does not start a connect', async ({
      page,
    }) => {
      await gotoGrid(page)
      const handle = page.locator('.gv-handle').first()
      await expect(handle).toBeAttached()
      const [x, y] = await center(handle)
      await page.mouse.move(x, y)
      await page.mouse.down({ button: 'right' })
      await page.mouse.move(x + 50, y + 80, { steps: 4 })
      await expect(page.locator('.gv-wire-line.adding')).toHaveCount(0)
      await page.mouse.up({ button: 'right' })
    })
  })

  test.describe('a second finger does not steer a drag', () => {
    let priorTags = null

    test.afterEach(async ({ page }) => {
      if (priorTags !== null) await setTags(page, 'trinity-system', priorTags)
      priorTags = null
    })

    test('@smoke a second finger moving does not move the department block', async ({ page }) => {
      await gotoGrid(page)
      priorTags = await getTags(page, 'trinity-system')
      await setTags(page, 'trinity-system', ['dept-e2e-drag'])
      const head = page.locator('.gv-zone', { hasText: 'e2e-drag' }).locator('.gv-zonehead')
      await expect(head).toBeVisible({ timeout: 15000 })
      const [hx, hy] = await center(head)
      await page.mouse.move(hx, hy)
      await page.mouse.wheel(0, -500)
      await page.waitForTimeout(200)
      const [x, y] = await center(head)
      const before = await allTransforms(page)
      const pad = await touchPad(page)
      await pad.start(x, y, 1)
      await pad.move(x + 40, y, 1)
      await page.waitForTimeout(150)
      // Whichever block the first finger picked up (see pressedBlock above).
      const names = await page
        .locator('.gv-tile.blockdrag')
        .evaluateAll((els) => els.map((el) => el.dataset.agent))
      expect(names.length).toBeGreaterThan(0)
      const first = await blockAt(page, names)
      expect(first).not.toEqual(Object.fromEntries(names.map((n) => [n, before[n]])))
      await pad.raw('touchStart', [[x + 40, y, 1], [x + 400, y + 300, 2]])
      await pad.raw('touchMove', [[x + 40, y, 1], [x + 520, y + 360, 2]])
      await page.waitForTimeout(150)
      expect(await blockAt(page, names)).toEqual(first)
      await pad.cancel()
    })

    test('@smoke a second finger moving does not steer the connect draft', async ({ page }) => {
      await gotoGrid(page)
      const handle = page.locator('.gv-handle').first()
      await expect(handle).toBeAttached()
      const [x, y] = await center(handle)
      const pad = await touchPad(page)
      await pad.start(x, y, 1)
      await pad.move(x + 10, y + 40, 1)
      const draftPath = () => page.locator('.gv-wire-line.adding').getAttribute('d')
      await expect(page.locator('.gv-wire-line.adding')).toHaveCount(1)
      await page.waitForTimeout(150)
      const first = await draftPath()
      await pad.raw('touchStart', [[x + 10, y + 40, 1], [x + 300, y + 200, 2]])
      await pad.raw('touchMove', [[x + 10, y + 40, 1], [x + 360, y + 260, 2]])
      await page.waitForTimeout(150)
      expect(await draftPath()).toBe(first)
      await pad.cancel()
    })
  })

  test.describe('tile move', () => {
    const NAME = 'trinity-system'

    async function beginTileDrag(page, { touch = false } = {}) {
      await gotoGrid(page)
      const tile = page.locator(`.gv-tile[data-agent="${NAME}"]`)
      await expect(tile).toBeVisible()
      const [x, y] = await center(tile)
      const home = await tileTransform(page, NAME)
      if (touch) {
        const pad = await touchPad(page)
        await pad.start(x, y)
        for (let i = 1; i <= 5; i++) await pad.move(x + 60 * i, y + 40 * i)
        return { pad, home }
      }
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 300, y + 200, { steps: 6 })
      return { home }
    }
    const dragging = (page) => page.locator('.gv-tile.dragging')

    test('@smoke a cancelled touch drops the tile back where it started', async ({ page }) => {
      const { pad, home } = await beginTileDrag(page, { touch: true })
      await expect(dragging(page)).toHaveCount(1)
      await pad.cancel()
      await expect(dragging(page)).toHaveCount(0)
      await page.waitForTimeout(500)
      expect(await tileTransform(page, NAME)).toBe(home)
    })

    test('@smoke window blur mid-drag drops the tile back where it started', async ({ page }) => {
      const { home } = await beginTileDrag(page)
      await expect(dragging(page)).toHaveCount(1)
      await loseFocus(page)
      await expect(dragging(page)).toHaveCount(0)
      await page.mouse.up()
      await page.waitForTimeout(500)
      expect(await tileTransform(page, NAME)).toBe(home)
    })

    test('@smoke Escape mid-drag drops the tile back where it started', async ({ page }) => {
      const { home } = await beginTileDrag(page)
      await expect(dragging(page)).toHaveCount(1)
      await page.keyboard.press('Escape')
      await expect(dragging(page)).toHaveCount(0)
      await page.mouse.up()
      await page.waitForTimeout(500)
      expect(await tileTransform(page, NAME)).toBe(home)
    })

    test('@smoke losing pointer capture mid-drag drops the tile back where it started', async ({
      page,
    }) => {
      const { home } = await beginTileDrag(page)
      await expect(dragging(page)).toHaveCount(1)
      await page.evaluate(() => {
        const tile = document.querySelector('.gv-tile.dragging')
        for (let id = 0; id < 40; id++) {
          if (tile.hasPointerCapture(id)) tile.releasePointerCapture(id)
        }
      })
      await expect(dragging(page)).toHaveCount(0)
      await page.mouse.up()
      await page.waitForTimeout(500)
      expect(await tileTransform(page, NAME)).toBe(home)
      // The canvas pans again: nothing is left holding the gesture.
      const [x, y] = await emptyPoint(page)
      const before = await world(page)
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x - 70, y - 30, { steps: 5 })
      await page.mouse.up()
      expect((await world(page)).x - before.x).toBeCloseTo(-70, 0)
    })

    test('@smoke a mouse move with no button held drops the tile back where it started', async ({
      page,
    }) => {
      const { home } = await beginTileDrag(page)
      await expect(dragging(page)).toHaveCount(1)
      await page.evaluate(() => {
        document.querySelector('.gv-grid').dispatchEvent(
          new PointerEvent('pointermove', {
            pointerId: 1, pointerType: 'mouse', buttons: 0, bubbles: true, clientX: 10, clientY: 10,
          })
        )
      })
      await expect(dragging(page)).toHaveCount(0)
      await page.mouse.up()
      await page.waitForTimeout(500)
      expect(await tileTransform(page, NAME)).toBe(home)
    })

    test('releasing the pointer still moves the tile', async ({ page }) => {
      const { home } = await beginTileDrag(page)
      await page.mouse.up()
      await expect
        .poll(() => tileTransform(page, NAME), { timeout: 5000 })
        .not.toBe(home)
    })
  })

  test.describe('canvas pan', () => {
    async function beginPan(page) {
      await gotoGrid(page)
      const [x, y] = await emptyPoint(page)
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x - 40, y, { steps: 4 })
      await expect(page.locator('.fleet-canvas.panning')).toHaveCount(1)
      return { x, y }
    }

    test('@smoke window blur mid-pan ends the pan', async ({ page }) => {
      const { x, y } = await beginPan(page)
      await loseFocus(page)
      await expect(page.locator('.fleet-canvas.panning')).toHaveCount(0)
      // The release happened while the window was away: later moves must not pan.
      const before = await world(page)
      await page.mouse.move(x - 140, y - 60, { steps: 4 })
      expect(await world(page)).toEqual(before)
      await page.mouse.up()
    })

    test('@smoke losing pointer capture mid-pan ends the pan', async ({ page }) => {
      await beginPan(page)
      await page.evaluate(() => {
        const canvas = document.querySelector('.fleet-canvas')
        // Whichever pointer holds the capture lets go, as it does when the
        // captured element is re-rendered or the browser takes the pointer.
        for (let id = 0; id < 40; id++) {
          if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id)
        }
      })
      await expect(page.locator('.fleet-canvas.panning')).toHaveCount(0)
      await page.mouse.up()
    })

    test('@smoke zooming with the wheel mid-pan does not snap the view back', async ({
      page,
    }) => {
      await gotoGrid(page)
      const [x, y] = await emptyPoint(page)
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x - 30, y, { steps: 3 })
      await page.mouse.wheel(0, -400)
      const zoomed = await world(page)
      await page.mouse.move(x - 32, y)
      const after = await world(page)
      // The next 2 px of pan moves the view 2 px; it does not snap back to the
      // translation the pan started from.
      expect(after.z).toBeCloseTo(zoomed.z, 5)
      expect(Math.abs(after.x - zoomed.x)).toBeLessThan(4)
      expect(Math.abs(after.y - zoomed.y)).toBeLessThan(4)
      await page.mouse.up()
    })
  })

  test.describe('wheel and pinch zoom', () => {
    async function zoomAfter(page, wheelInit, ctrl = false) {
      const [x, y] = await emptyPoint(page)
      await page.mouse.move(x, y)
      const before = (await world(page)).z
      await page.evaluate(
        ([px, py, init, ctrlKey]) => {
          const canvas = document.querySelector('.fleet-canvas')
          canvas.dispatchEvent(
            new WheelEvent('wheel', {
              ...init,
              ctrlKey,
              clientX: px,
              clientY: py,
              bubbles: true,
              cancelable: true,
            })
          )
        },
        [x, y, wheelInit, ctrl]
      )
      return (await world(page)).z / before
    }

    test('@smoke one notch of a line-mode wheel zooms like a pixel-mode notch', async ({ page }) => {
      await gotoGrid(page)
      // Firefox reports a wheel notch as 3 lines, not 100 pixels.
      const ratio = await zoomAfter(page, { deltaY: -3, deltaMode: 1 })
      expect(ratio).toBeGreaterThan(1.1)
    })

    test('@smoke a trackpad pinch (ctrl + small wheel deltas) zooms at a usable rate', async ({
      page,
    }) => {
      await gotoGrid(page)
      // Ten events of 4 px: the size of a deliberate pinch.
      let total = 1
      for (let i = 0; i < 10; i++) total *= await zoomAfter(page, { deltaY: -4 }, true)
      expect(total).toBeGreaterThan(1.5)
    })

    test('a pixel-mode wheel notch keeps its rate', async ({ page }) => {
      await gotoGrid(page)
      const ratio = await zoomAfter(page, { deltaY: -100 })
      expect(ratio).toBeGreaterThan(1.1)
      expect(ratio).toBeLessThan(1.3)
    })
  })

  test.describe('press on a reporting line', () => {
    const LINE_BOSS = 'e2e-line-boss'
    const LINE_REP = 'e2e-line-rep'
    const openWithLine = (page) =>
      gotoGridWithStandIns(page, {
        names: [LINE_BOSS, LINE_REP],
        tags: { [LINE_REP]: [`reports-to-${LINE_BOSS}`] },
      })
    const ownWire = (page) => page.locator(`.gv-wire[data-edge="${LINE_REP}→${LINE_BOSS}"]`)
    const wireMid = (page) =>
      ownWire(page)
        .locator('.gv-wire-hit')
        .evaluate((path) => {
          const q = path.getPointAtLength(path.getTotalLength() / 2)
          const m = path.getScreenCTM()
          return [m.a * q.x + m.c * q.y + m.e, m.b * q.x + m.d * q.y + m.f]
        })

    test('@smoke dragging from a line pans the canvas and keeps the line', async ({ page }) => {
      await openWithLine(page)
      const edges = await page.locator('.gv-wire').count()
      const [x, y] = await wireMid(page)
      const before = await world(page)
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 80, y + 60, { steps: 8 })
      await page.mouse.up()
      const after = await world(page)
      expect(after.x - before.x).toBeCloseTo(80, 0)
      expect(after.y - before.y).toBeCloseTo(60, 0)
      await expect(page.locator('.gv-wire')).toHaveCount(edges)
    })

    test('@smoke a press on a line released outside the canvas does not pan on the next move', async ({
      page,
    }) => {
      await openWithLine(page)
      const [x, y] = await wireMid(page)
      await page.mouse.move(x, y)
      await page.mouse.down()
      // The release lands on the page header, where the canvas never sees it.
      await page.evaluate(() => {
        document.body.dispatchEvent(
          new PointerEvent('pointerup', { pointerId: 1, pointerType: 'mouse', bubbles: true })
        )
      })
      const before = await world(page)
      await page.mouse.move(x + 60, y + 90, { steps: 6 })
      await page.mouse.move(x + 120, y + 140, { steps: 6 })
      expect(await world(page)).toEqual(before)
      await expect(page.locator('.fleet-canvas.panning')).toHaveCount(0)
      await page.mouse.up()
    })

    test('@smoke a bare mouse move with no button held ends a pending line press', async ({ page }) => {
      await openWithLine(page)
      const [x, y] = await wireMid(page)
      await page.mouse.move(x, y)
      await page.mouse.down()
      // The release never reaches the page: send a move that reports no buttons.
      await page.evaluate(
        ([px, py]) => {
          document.querySelector('.fleet-canvas').dispatchEvent(
            new PointerEvent('pointermove', {
              pointerId: 1, pointerType: 'mouse', buttons: 0, bubbles: true, clientX: px, clientY: py,
            })
          )
        },
        [x + 1, y + 1]
      )
      const before = await world(page)
      await page.evaluate(
        ([px, py]) => {
          document.querySelector('.fleet-canvas').dispatchEvent(
            new PointerEvent('pointermove', {
              pointerId: 1, pointerType: 'mouse', buttons: 0, bubbles: true, clientX: px, clientY: py,
            })
          )
        },
        [x + 90, y + 90]
      )
      expect(await world(page)).toEqual(before)
    })
  })

  test.describe('type-to-filter active', () => {
    const pill = (page) => page.getByTestId('filter-pill')
    const pillInput = (page) => pill(page).getByRole('textbox', { name: 'Filter agents' })
    async function openFilter(page, query) {
      await page.keyboard.press('/')
      await expect(pillInput(page)).toBeFocused()
      await page.keyboard.type(query)
      await expect(page.locator('.gv-tile[data-agent="trinity-system"]')).toBeVisible()
    }

    test('@smoke a mouse pan still pans while the filter is open', async ({ page }) => {
      await gotoGrid(page)
      await openFilter(page, 'trinity')
      const [x, y] = await emptyPoint(page)
      const before = await world(page)
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x - 90, y - 40, { steps: 6 })
      await page.mouse.up()
      const after = await world(page)
      expect(after.x - before.x).toBeCloseTo(-90, 0)
      expect(after.y - before.y).toBeCloseTo(-40, 0)
      await expect(page.locator('.fleet-canvas.panning')).toHaveCount(0)
    })

    test('@smoke a touch pan still pans while the filter is open', async ({ page }) => {
      await gotoGrid(page)
      await openFilter(page, 'trinity')
      const [x, y] = await emptyPoint(page)
      const before = await world(page)
      const pad = await touchPad(page)
      await pad.start(x, y)
      for (let i = 1; i <= 5; i++) await pad.move(x - 18 * i, y - 8 * i)
      await pad.end()
      const after = await world(page)
      expect(after.x - before.x).toBeCloseTo(-90, 0)
      await expect(page.locator('.fleet-canvas.panning')).toHaveCount(0)
    })

    test('@smoke a tile still moves while the filter is open', async ({ page }) => {
      await gotoGrid(page)
      await openFilter(page, 'trinity')
      const tile = page.locator('.gv-tile[data-agent="trinity-system"]')
      const home = await tileTransform(page, 'trinity-system')
      const [x, y] = await center(tile)
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 300, y + 200, { steps: 6 })
      await expect(page.locator('.gv-tile.dragging')).toHaveCount(1)
      await page.mouse.up()
      await expect.poll(() => tileTransform(page, 'trinity-system'), { timeout: 5000 }).not.toBe(home)
    })

    test('@smoke filtering the dragged tile out mid-drag ends the drag', async ({ page }) => {
      await gotoGrid(page)
      await openFilter(page, 'trinity')
      const tile = page.locator('.gv-tile[data-agent="trinity-system"]')
      const [x, y] = await center(tile)
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 300, y + 200, { steps: 6 })
      await expect(page.locator('.gv-tile.dragging')).toHaveCount(1)
      await page.keyboard.type('zzzz-no-such-agent')
      await expect(page.locator('.gv-tile.dragging')).toHaveCount(0)
      await page.mouse.up()
      // Clearing the filter brings the tile back, in place and not stuck to the pointer.
      await page.keyboard.press('Escape')
      await expect(tile).toBeVisible()
      await page.mouse.move(x - 200, y + 100, { steps: 4 })
      await expect(page.locator('.gv-tile.dragging')).toHaveCount(0)
      await expect(page.locator('.fleet-canvas.panning')).toHaveCount(0)
    })
  })

  test.describe('press on a control inside a tile', () => {
    // The System Dashboard link is a .nodrag control on the trinity-system tile
    // (a fleet always has it). A press-drag that starts on it is neither a tile
    // move nor a pan.
    const link = (page) =>
      page.locator('.gv-tile[data-agent="trinity-system"] .nodrag').filter({ hasText: 'System Dashboard' })

    test('@smoke a mouse press-drag from the control neither moves the tile nor pans', async ({ page }) => {
      await gotoGrid(page)
      const home = await tileTransform(page, 'trinity-system')
      const before = await world(page)
      const [x, y] = await center(link(page))
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 200, y + 120, { steps: 6 })
      await expect(page.locator('.gv-tile.dragging')).toHaveCount(0)
      await expect(page.locator('.fleet-canvas.panning')).toHaveCount(0)
      await page.mouse.up()
      expect(await tileTransform(page, 'trinity-system')).toBe(home)
      expect(await world(page)).toEqual(before)
    })

    test('@smoke a touch press-drag from the control neither moves the tile nor pans', async ({ page }) => {
      await gotoGrid(page)
      const home = await tileTransform(page, 'trinity-system')
      const before = await world(page)
      const [x, y] = await center(link(page))
      const pad = await touchPad(page)
      await pad.start(x, y)
      for (let i = 1; i <= 5; i++) await pad.move(x + 40 * i, y + 24 * i)
      await expect(page.locator('.gv-tile.dragging')).toHaveCount(0)
      await expect(page.locator('.fleet-canvas.panning')).toHaveCount(0)
      await pad.end()
      expect(await tileTransform(page, 'trinity-system')).toBe(home)
      expect(await world(page)).toEqual(before)
    })

    test('@smoke a plain click on the control still opens its page', async ({ page }) => {
      await gotoGrid(page)
      await link(page).click()
      await expect(page).toHaveURL(/\/(system-agent|agents\/trinity-system)/)
    })
  })

  test.describe('after the Tiles menu was opened and closed', () => {
    const tilesButton = (page) => page.getByRole('button', { name: /^Tiles/ })

    async function panWorks(page) {
      const [x, y] = await emptyPoint(page)
      const before = await world(page)
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x - 70, y - 30, { steps: 5 })
      await page.mouse.up()
      const after = await world(page)
      expect(after.x - before.x).toBeCloseTo(-70, 0)
      expect(after.y - before.y).toBeCloseTo(-30, 0)
      await expect(page.locator('.fleet-canvas.panning')).toHaveCount(0)
    }

    test('@smoke panning works after the menu was closed with its own button', async ({ page }) => {
      await gotoGrid(page)
      await tilesButton(page).click()
      await expect(tilesButton(page)).toHaveAttribute('aria-expanded', 'true')
      await tilesButton(page).click()
      await expect(tilesButton(page)).toHaveAttribute('aria-expanded', 'false')
      await panWorks(page)
    })

    test('@smoke panning works after a press on the canvas closed the menu', async ({ page }) => {
      await gotoGrid(page)
      await tilesButton(page).click()
      await expect(tilesButton(page)).toHaveAttribute('aria-expanded', 'true')
      // The press that closes the menu is itself a pan.
      await panWorks(page)
      await expect(tilesButton(page)).toHaveAttribute('aria-expanded', 'false')
      await panWorks(page)
    })
  })

  test.describe('a second finger during a tile drag', () => {
    test('@smoke the tile keeps following the first finger and the canvas does not pan', async ({ page }) => {
      await gotoGrid(page)
      const tile = page.locator('.gv-tile[data-agent="trinity-system"]')
      const [x, y] = await center(tile)
      const home = await tileTransform(page, 'trinity-system')
      const pad = await touchPad(page)
      await pad.start(x, y, 1)
      for (let i = 1; i <= 4; i++) await pad.move(x + 40 * i, y + 20 * i, 1)
      await expect(page.locator('.gv-tile.dragging')).toHaveCount(1)
      const [ex, ey] = await emptyPoint(page)
      const worldBefore = await world(page)
      await pad.raw('touchStart', [[x + 160, y + 80, 1], [ex, ey, 2]])
      await pad.raw('touchMove', [[x + 160, y + 80, 1], [ex - 200, ey - 150, 2]])
      await page.waitForTimeout(150)
      await expect(page.locator('.fleet-canvas.panning')).toHaveCount(0)
      expect(await world(page)).toEqual(worldBefore)
      const during = await tileTransform(page, 'trinity-system')
      await pad.raw('touchMove', [[x + 200, y + 100, 1], [ex - 260, ey - 190, 2]])
      await page.waitForTimeout(150)
      // Still the same tile, still following finger one only.
      await expect(page.locator('.gv-tile.dragging')).toHaveCount(1)
      const later = await tileTransform(page, 'trinity-system')
      expect(later).not.toBe(during)
      expect(later).toMatch(/translate\(([-\d.]+)px, ([-\d.]+)px\)/)
      const m = later.match(/translate\(([-\d.]+)px, ([-\d.]+)px\)/)
      const d = during.match(/translate\(([-\d.]+)px, ([-\d.]+)px\)/)
      expect(+m[1] - +d[1]).toBeGreaterThan(0)
      await pad.end()
      await expect(page.locator('.gv-tile.dragging')).toHaveCount(0)
      expect(await world(page)).toEqual(worldBefore)
      expect(home).toBeTruthy()
    })
  })
})
