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

  test('the toast is announced through a live region that is mounted before its text', async ({ page }) => {
    await open(page)
    const live = page.locator('.gv-orgtoast-live')
    await expect(live).toHaveAttribute('role', 'status')
    await expect(live).toHaveText('')
    await orgButton(page).click()
    await expect(live).toContainText('Arranged as an org chart')
    await expect(live.locator('.gv-orgtoast')).toBeVisible()
    await live.locator('.undo').click()
    await expect(live).toHaveText('')
    await expect(live).toHaveAttribute('role', 'status')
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

  test('moving a department block turns Keep arranged off; one Undo restores every tile and the switch, and it survives a reload', async ({ page }) => {
    const dept = 'dept-e2e-blk'
    const names = [BOSS, MID, R1, R2]
    await gotoGridWithStandIns(page, {
      names,
      tags: {
        [BOSS]: [dept],
        [MID]: [dept, `reports-to-${BOSS}`],
        [R1]: [dept, `reports-to-${MID}`],
        [R2]: [dept, `reports-to-${MID}`],
      },
    })
    const worldPos = async () => {
      const out = {}
      for (const n of names) {
        await box(page, n)
        out[n] = await tile(page, n).evaluate((el) => {
          const w = document.querySelector('.gv-world')
          const m = (w.style.transform || '').match(/translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([-\d.]+)\)/)
          const r = el.getBoundingClientRect()
          const c = w.parentElement.getBoundingClientRect()
          return [
            Math.round((r.x - c.x - Number(m[1])) / Number(m[3])) + 0,
            Math.round((r.y - c.y - Number(m[2])) / Number(m[3])) + 0,
          ]
        })
      }
      return out
    }
    await orgButton(page).click()
    await keepSwitch(page).click()
    await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'true')
    await page.locator('.gv-orgtoast').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {})
    const arranged = await worldPos()

    const head = page.locator('.gv-zone', { hasText: 'e2e-blk' }).locator('.gv-zonehead')
    await expect(head).toBeVisible()
    // Zoom in on the header: fitted, it is a few pixels tall.
    let hb = await head.boundingBox()
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2)
    await page.mouse.wheel(0, -500)
    await page.waitForTimeout(200)
    hb = await head.boundingBox()
    const [hx, hy] = [hb.x + hb.width / 2, hb.y + hb.height / 2]
    await page.mouse.move(hx, hy)
    await page.mouse.down()
    await page.mouse.move(hx + 40, hy, { steps: 4 })
    await page.mouse.move(hx + 400, hy + 60, { steps: 12 })
    await page.mouse.up()

    await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'false')
    await expect(page.locator('.gv-orgtoast')).toContainText('Keep arranged turned off')
    expect(await worldPos()).not.toEqual(arranged)

    await page.locator('.gv-orgtoast .undo').click()
    await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'true')
    await expect.poll(worldPos).toEqual(arranged)

    await page.reload()
    await page.getByRole('button', { name: 'grid', exact: true }).click()
    for (const n of names) await expect(tile(page, n)).toBeVisible({ timeout: 15000 })
    await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'true')
    await expect.poll(worldPos).toEqual(arranged)
  })

  for (const n of [13, 19, 25]) {
    test(`@smoke hovering a line names it and a click removes that line, not its neighbour (${n} reports)`, async ({ page }) => {
      test.setTimeout(180000)
      // A wide screen keeps the lanes far enough apart on screen to aim at one.
      await page.setViewportSize({ width: 3840, height: 2160 })
      const boss = 'e2e-pack-boss'
      const kids = Array.from({ length: n }, (_, i) => `e2e-pack-${String(i).padStart(2, '0')}`)
      const tags = Object.fromEntries(kids.map((k) => [k, [`reports-to-${boss}`]]))
      const { writes } = await gotoGridWithStandIns(page, { names: [boss, ...kids], tags })
      const ownWires = page.locator(`.gv-wire[data-edge$="→${boss}"]`)
      await orgButton(page).click()
      await keepSwitch(page).click()
      await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'true')
      await expect(ownWires).toHaveCount(n)
      await page.locator('.gv-orgtoast .undo').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {})
      await page.waitForTimeout(800)

      // A pointer position is a whole pixel. For one line: a pixel beside the
      // middle of its own vertical run that is nearer to this line's drawn path
      // than to any other line's, so it is the line you see under the pointer.
      const pickOf = (id) =>
        page.evaluate((want) => {
          const lines = [...document.querySelectorAll('.gv-wire')].map((g) => {
            const path = g.querySelector('.gv-wire-line')
            const m = path.getScreenCTM()
            const nums = path.getAttribute('d').match(/-?[\d.]+/g).map(Number)
            const pts = []
            for (let i = 0; i + 1 < nums.length; i += 2) {
              pts.push([m.a * nums[i] + m.c * nums[i + 1] + m.e, m.b * nums[i] + m.d * nums[i + 1] + m.f])
            }
            return { id: g.dataset.edge, pts }
          })
          const dist = (pts, x, y) => {
            let best = Infinity
            for (let i = 0; i + 1 < pts.length; i++) {
              const [a, b] = [pts[i], pts[i + 1]]
              const dx = b[0] - a[0]
              const dy = b[1] - a[1]
              const l2 = dx * dx + dy * dy
              const t = l2 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2)) : 0
              best = Math.min(best, Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy))
            }
            return best
          }
          const own = lines.find((l) => l.id === want)
          let run = null
          for (let i = 0; i + 1 < own.pts.length; i++) {
            const [a, b] = [own.pts[i], own.pts[i + 1]]
            const len = Math.abs(b[1] - a[1])
            if (Math.abs(a[0] - b[0]) < 1e-6 && len > 0 && (!run || len > run.len)) {
              run = { len, x: a[0], y: (a[1] + b[1]) / 2 }
            }
          }
          const y = Math.round(run.y)
          let found = null
          for (const d of [0, -1, 1, -2, 2, -3, 3]) {
            const x = Math.round(run.x) + d
            const ds = lines.map((l) => [l.id, dist(l.pts, x, y)]).sort((p, q) => p[1] - q[1])
            if (ds[0][0] === want && ds[1][1] - ds[0][1] > 0.25 && (!found || ds[0][1] < found.d)) {
              found = { x, y, d: ds[0][1] }
            }
          }
          return found ? [found.x, found.y] : null
        }, id)
      // Settled: the same spot twice in a row (arranges animate the tiles).
      const settled = async (id) => {
        let last = await pickOf(id)
        if (!last) return null
        for (let i = 0; i < 20; i++) {
          await page.waitForTimeout(150)
          const now = await pickOf(id)
          if (now && last && now[0] === last[0] && now[1] === last[1]) return now
          last = now
        }
        return last
      }
      const ids = kids.map((k) => `${k}→${boss}`)
      const wrong = []
      const unaimable = []
      const chipWrong = []
      for (const id of ids) {
        const spot = await settled(id)
        if (!spot) {
          unaimable.push(id)
          continue
        }
        const [x, y] = spot
        const before = writes.length
        // The chip names the line under the pointer before it is clicked.
        await page.mouse.move(x, y)
        const chip = `${id.split('→')[0]} → ${boss}`
        await expect(page.locator('.gv-edgechip')).toContainText(chip, { timeout: 3000 }).catch(async () => {
          chipWrong.push(`${id} chip said ${await page.locator('.gv-edgechip').allTextContents()}`)
        })
        await page.mouse.click(x, y)
        await expect.poll(() => writes.length).toBeGreaterThan(before)
        const report = id.split('→')[0]
        if (writes[before].name !== report) wrong.push(`${id} removed ${writes[before].name}`)
        await page.locator('.gv-orgtoast .undo').click()
        await expect(ownWires).toHaveCount(n)
      }
      // Only the first row (one shared bus, no lane of its own) has no pixel of its own.
      expect(unaimable.length).toBeLessThanOrEqual(6)
      expect(unaimable.length).toBeLessThan(n)
      expect(chipWrong).toEqual([])
      expect(wrong).toEqual([])
    })
  }

  // The line a press lands on is the line the click removes: it is picked at
  // the press (a pointer event carries a fractional point), shown in the chip
  // at once, and kept through a small drift before the release.
  for (const n of [19, 25]) {
    test.describe(`a press names its line (${n} reports)`, () => {
      const boss = 'e2e-pack-boss'
      const kids = Array.from({ length: n }, (_, i) => `e2e-pack-${String(i).padStart(2, '0')}`)
      const ids = kids.map((k) => `${k}→${boss}`)

      async function packed(page) {
        await page.setViewportSize({ width: 3840, height: 2160 })
        const tags = Object.fromEntries(kids.map((k) => [k, [`reports-to-${boss}`]]))
        const { writes } = await gotoGridWithStandIns(page, { names: [boss, ...kids], tags })
        const ownWires = page.locator(`.gv-wire[data-edge$="→${boss}"]`)
        await orgButton(page).click()
        await keepSwitch(page).click()
        await expect(keepSwitch(page)).toHaveAttribute('aria-checked', 'true')
        await expect(ownWires).toHaveCount(n)
        await page.locator('.gv-orgtoast .undo').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {})
        await page.waitForTimeout(800)
        return { writes, ownWires }
      }

      // The middle of a line's longest vertical run, on its own drawn stroke,
      // when no other line is as near: the exact (fractional) point to press.
      const strokePoint = (page, id) =>
        page.evaluate((want) => {
          const lines = [...document.querySelectorAll('.gv-wire')].map((g) => {
            const path = g.querySelector('.gv-wire-line')
            const m = path.getScreenCTM()
            const nums = path.getAttribute('d').match(/-?[\d.]+/g).map(Number)
            const pts = []
            for (let i = 0; i + 1 < nums.length; i += 2) {
              pts.push([m.a * nums[i] + m.c * nums[i + 1] + m.e, m.b * nums[i] + m.d * nums[i + 1] + m.f])
            }
            return { id: g.dataset.edge, pts }
          })
          const dist = (pts, x, y) => {
            let best = Infinity
            for (let i = 0; i + 1 < pts.length; i++) {
              const [a, b] = [pts[i], pts[i + 1]]
              const dx = b[0] - a[0]
              const dy = b[1] - a[1]
              const l2 = dx * dx + dy * dy
              const t = l2 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2)) : 0
              best = Math.min(best, Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy))
            }
            return best
          }
          const own = lines.find((l) => l.id === want)
          let run = null
          for (let i = 0; i + 1 < own.pts.length; i++) {
            const [a, b] = [own.pts[i], own.pts[i + 1]]
            const len = Math.abs(b[1] - a[1])
            if (Math.abs(a[0] - b[0]) < 1e-6 && len > 0 && (!run || len > run.len)) {
              run = { len, x: a[0], y: (a[1] + b[1]) / 2 }
            }
          }
          if (!run) return null
          const ds = lines.map((l) => [l.id, dist(l.pts, run.x, run.y)]).sort((p, q) => p[1] - q[1])
          return ds[0][0] === want && ds[1][1] - ds[0][1] > 0.25 ? [run.x, run.y] : null
        }, id)

      const settledPoint = async (page, id) => {
        let last = await strokePoint(page, id)
        for (let i = 0; i < 20; i++) {
          await page.waitForTimeout(150)
          const now = await strokePoint(page, id)
          if (now && last && now[0] === last[0] && now[1] === last[1]) return now
          last = now
        }
        return last
      }

      // A click is only delivered to a line when the release is on the same
      // press area as the press (otherwise the browser sends it to the layer).
      const sameArea = (page, a, b) =>
        page.evaluate(([p, q]) => {
          const area = (pt) => document.elementFromPoint(pt[0], pt[1])?.closest('.gv-wire-hit') || null
          return !!area(p) && area(p) === area(q)
        }, [a, b])

      test(`@smoke a press, a 1.5 px drift and a release remove the line the chip named (${n} reports)`, async ({ page }) => {
        test.setTimeout(240000)
        const { writes, ownWires } = await packed(page)
        const wrong = []
        let aimed = 0
        let drifted = 0
        for (const id of ids) {
          const spot = await settledPoint(page, id)
          if (!spot) continue
          aimed++
          const report = id.split('→')[0]
          for (const drift of [1.5, -1.5]) {
            if (!(await sameArea(page, spot, [spot[0] + drift, spot[1]]))) continue
            drifted++
            const before = writes.length
            await page.mouse.move(spot[0], spot[1])
            await page.mouse.down()
            await expect(page.locator('.gv-edgechip')).toContainText(`${report} → ${boss}`)
            await page.mouse.move(spot[0] + drift, spot[1])
            await page.mouse.up()
            await expect.poll(() => writes.length).toBeGreaterThan(before)
            if (writes[before].name !== report) wrong.push(`${id} drift ${drift} removed ${writes[before].name}`)
            await page.locator('.gv-orgtoast .undo').click()
            await expect(ownWires).toHaveCount(n)
          }
        }
        expect(aimed).toBeGreaterThan(n / 2)
        expect(drifted).toBeGreaterThan(n / 2)
        expect(wrong).toEqual([])
      })

      test(`@smoke a pointer resting on a line gets its chip on press, and the click removes that line (${n} reports)`, async ({ page }) => {
        test.setTimeout(240000)
        const { writes, ownWires } = await packed(page)
        const wrong = []
        let aimed = 0
        for (const id of ids) {
          const spot = await settledPoint(page, id)
          if (!spot) continue
          aimed++
          const report = id.split('→')[0]
          const before = writes.length
          // The pointer got here without a move over the line (a pan ended on
          // it, or the line above it was just removed): no chip yet.
          await page.mouse.move(spot[0], spot[1])
          await page.evaluate((want) => {
            document
              .querySelector(`.gv-wire[data-edge="${want}"] .gv-wire-hit`)
              .dispatchEvent(new PointerEvent('pointerleave', { bubbles: false }))
          }, id)
          await expect(page.locator('.gv-edgechip')).toHaveCount(0)
          await page.mouse.down()
          await expect(page.locator('.gv-edgechip')).toContainText(`${report} → ${boss}`)
          await page.mouse.up()
          await expect.poll(() => writes.length).toBeGreaterThan(before)
          if (writes[before].name !== report) wrong.push(`${id} removed ${writes[before].name}`)
          await page.locator('.gv-orgtoast .undo').click()
          await expect(ownWires).toHaveCount(n)
        }
        expect(aimed).toBeGreaterThan(n / 2)
        expect(wrong).toEqual([])
      })

      // A press that is released off its line (but inside the pan slop) is not
      // a click on that line: its chip must not follow the pointer to others.
      test(`@smoke a release off the pressed line leaves no stale chip, and a click with another button held removes nothing (${n} reports)`, async ({ page }) => {
        test.setTimeout(240000)
        const { writes, ownWires } = await packed(page)
        const aimable = []
        for (const id of ids) {
          const spot = await settledPoint(page, id)
          if (spot) aimable.push({ id, spot })
          if (aimable.length === 3) break
        }
        expect(aimable.length).toBe(3)
        const [first, second, third] = aimable

        // A press point on a press area, and a point under 4 px away that is
        // not on that same area.
        const pair = await page.evaluate(([x, y]) => {
          const area = (px, py) => document.elementFromPoint(px, py)?.closest('.gv-wire-hit') || null
          for (const d of [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, -6, 6, -7, 7]) {
            for (const step of [3, -3, 3.5, -3.5, 2, -2]) {
              const p = [x + d, y]
              const q = [p[0] + step, y]
              const a = area(p[0], p[1])
              if (a && area(q[0], q[1]) !== a) return [p, q]
            }
          }
          return null
        }, first.spot)
        expect(pair).not.toBeNull()
        const [press, off] = pair

        const before = writes.length
        await page.mouse.move(press[0], press[1])
        await page.mouse.down()
        await page.mouse.move(off[0], off[1])
        await page.mouse.up()

        // Hover another line: the chip names that line, not the pressed one.
        await page.mouse.move(second.spot[0], second.spot[1])
        await expect(page.locator('.gv-edgechip')).toContainText(`${second.id.split('→')[0]} → ${boss}`)
        expect(writes.length).toBe(before)

        // With the middle button held, a left click on another line removes
        // nothing: the pressed line is not taken by a click that is not its own.
        await page.mouse.move(third.spot[0], third.spot[1])
        await page.mouse.down({ button: 'middle' })
        await page.mouse.down({ button: 'left' })
        await page.mouse.up({ button: 'left' })
        await page.mouse.up({ button: 'middle' })
        await page.waitForTimeout(500)
        expect(writes.length).toBe(before)
        await expect(ownWires).toHaveCount(n)
        await expect(page.locator(`.gv-wire[data-edge="${first.id}"]`)).toHaveCount(1)
      })
    })
  }
})
