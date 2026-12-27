import { expect, test } from '@playwright/test'
import { seedSession } from './helpers'

// 403 em todo item (provedor barrando a conta/IP): o app nao pode martelar dezenas de categorias nem repetir; mostra o erro rapido.
test('catalogo com 403 em tudo: para cedo e mostra erro', async ({ page }) => {
  await seedSession(page)
  const cats = Array.from({ length: 40 }, (_, i) => ({ category_id: String(i + 1), category_name: `Cat ${i + 1}`, parent_id: 0 }))
  let itemCalls = 0
  await page.route('**/api/xtream**', async (route) => {
    const a = new URL(route.request().url()).searchParams.get('action')
    if (a === 'get_vod_categories') return route.fulfill({ json: cats })
    if (a === 'get_vod_streams') {
      itemCalls++
      return route.fulfill({ status: 403, body: 'nginx', headers: { 'x-diag': 'direto=403;relay=403;tentativas=5' } })
    }
    return route.fulfill({ json: [] })
  })
  await page.goto('/movies')
  await expect(page.getByText(/O provedor está barrando o servidor do PedreiraFlix agora/).first()).toBeVisible({ timeout: 15_000 })
  await page.waitForTimeout(1500)
  expect(itemCalls).toBeLessThan(12) // sem disjuntor+retry eram 40 x 3 = 120
})
