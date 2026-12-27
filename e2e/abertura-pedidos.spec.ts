import { expect, test } from '@playwright/test'
import { seedSession } from './helpers'

// O provedor recusa rajadas (403): ao abrir, so a primeira leva de categorias e pedida; o resto sai ao rolar ou procurar.
test('abertura pede so a primeira leva de categorias; mais ao rolar; guardado nao pede de novo', async ({ page }) => {
  await seedSession(page)
  let itens = 0
  await page.route('**/api/xtream**', (route) => {
    const action = new URL(route.request().url()).searchParams.get('action')
    if (action === 'get_vod_categories') {
      return route.fulfill({ json: Array.from({ length: 20 }, (_, i) => ({ category_id: String(300 + i), category_name: `Cat ${i}` })) })
    }
    if (action === 'get_vod_streams') {
      itens++
      return route.fulfill({ json: [] })
    }
    return route.fallback()
  })
  await page.goto('/')
  await expect.poll(() => itens).toBe(6)
  await page.waitForTimeout(1500)
  expect(itens).toBe(6)

  await page.goto('/movies')
  await page.locator('main').evaluate((el) => el.scrollIntoView())
  await page.evaluate(() => document.querySelectorAll('*').forEach((e) => { if (e.scrollHeight > e.clientHeight + 10) e.scrollTop = e.scrollHeight }))
  await expect.poll(() => itens, { timeout: 8000 }).toBeGreaterThan(6)
})
