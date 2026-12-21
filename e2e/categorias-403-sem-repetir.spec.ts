import { expect, test } from '@playwright/test'
import { login } from './helpers'

// Categoria recusada (403): voltar a tela logo em seguida nao pede a mesma lista de novo ao provedor.
test('403 recente nao e repetido ao voltar para a tela', async ({ page }) => {
  let calls = 0
  await page.route('**/api/xtream**', (route) => {
    if (new URL(route.request().url()).searchParams.get('action') === 'get_vod_info') {
      calls++
      return route.fulfill({ status: 403, body: 'nginx' })
    }
    return route.fallback()
  })
  await login(page)
  await page.goto('/movies/1')
  await page.waitForTimeout(1500)
  const antes = calls
  expect(antes).toBeGreaterThan(0)
  await page.getByRole('link', { name: 'Início' }).first().click().catch(() => {})
  await page.goBack()
  await page.waitForTimeout(1500)
  expect(calls).toBe(antes)
})
