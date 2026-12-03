import { expect } from '@playwright/test'
import { resetServerGridPrefs } from './grid-prefs.js'

/**
 * Open the Dashboard Grid with extra stand-in agents.
 *
 * A live stack only guarantees `trinity-system`, and a reporting line needs
 * two tiles. So the roster response is extended in the browser with stand-in
 * agents and their tag writes are answered locally: a spec drives the real
 * gestures and reads the real tag PUT the app sends, while nothing is written
 * to the live fleet (nothing to clean up; the grid prefs are reset like every
 * other grid spec).
 *
 *   names  stand-in agent names (must not exist on the stack)
 *   tags   optional starting tags, e.g. { rep: ['reports-to-boss'] }, so a
 *          wire exists without a drag
 *
 * Returns { writes, tags }: every tag PUT the app sent, and the live tag map.
 */
export async function gotoGridWithStandIns(page, { names, tags: seed = {} }) {
  const writes = []
  const tags = Object.fromEntries(names.map((n) => [n, seed[n] ? [...seed[n]] : []]))
  const isStandInTags = (url) => {
    const m = new URL(url).pathname.match(/^\/api\/agents\/([^/]+)\/tags$/)
    return m && names.includes(decodeURIComponent(m[1]))
  }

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
      json: [...roster.filter((a) => !names.includes(a.name)), ...names.map(standIn)],
    })
  })
  await page.route(isStandInTags, async (route) => {
    const req = route.request()
    if (req.method() !== 'PUT') return route.continue()
    const name = decodeURIComponent(new URL(req.url()).pathname.split('/')[3])
    const body = req.postDataJSON()
    writes.push({ name, tags: body.tags })
    tags[name] = body.tags
    await route.fulfill({ json: { tags: body.tags } })
  })

  await page.goto('/')
  await resetServerGridPrefs(page)
  await page.getByRole('button', { name: 'grid', exact: true }).click()
  await expect(page.locator('.fleet-canvas')).toBeVisible()
  for (const n of names) {
    await expect(page.locator(`.gv-tile[data-agent="${n}"]`)).toBeVisible({ timeout: 15000 })
  }
  return { writes, tags }
}
