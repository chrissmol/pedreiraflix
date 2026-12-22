import { expect, test, type Page } from '@playwright/test'
import { seedSession } from './helpers'

// Provedor fora do ar, filtro sem resultado e canais ainda chegando: cada tela diz o que houve, uma vez so, e oferece a saida.
const cair = (page: Page) => page.route('**/api/xtream**', (r) => r.fulfill({ status: 500, body: 'erro' }))
const tentar = (page: Page) => page.getByRole('button', { name: 'Tentar de novo' })
const FIRE_TV = 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36'

for (const rota of ['/', '/live', '/guide', '/movies', '/series', '/categorias']) {
  test(`provedor fora do ar em ${rota}: um cartao so, com saida`, async ({ page }) => {
    await seedSession(page)
    await cair(page)
    await page.goto(rota)
    await expect(tentar(page)).toHaveCount(1, { timeout: 15_000 })
    await expect(page.getByText(/^Nenhum canal/)).toHaveCount(0)

    await page.unroute('**/api/xtream**')
    await tentar(page).click()
    await expect(page.getByRole('alert')).toHaveCount(0)
  })
}

test('no Inicio o "Tentar de novo" recupera filmes e series', async ({ page }) => {
  await seedSession(page)
  await cair(page)
  await page.goto('/')
  await expect(tentar(page)).toHaveCount(1, { timeout: 15_000 })
  await page.unroute('**/api/xtream**')
  await tentar(page).click()
  await expect(page.getByRole('heading', { name: 'Novidades em filmes' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Drama' })).toBeVisible()
})

test('categoria que nao existe mais: avisa e "Limpar filtros" volta ao catalogo', async ({ page }) => {
  await seedSession(page)
  await page.goto('/movies?category=nao-existe')
  await expect(page.getByText('Nenhum título com esses filtros.')).toBeVisible()
  await page.getByRole('button', { name: 'Limpar filtros' }).click()
  await expect(page.getByRole('heading', { name: 'Ação' })).toBeVisible()
  await expect(page).toHaveURL(/\/movies$/)
})

test('canais ainda chegando: esqueleto, nunca "Nenhum canal encontrado"', async ({ page }) => {
  let soltar = () => {}
  const espera = new Promise<void>((r) => (soltar = r))
  await page.route(/action=get_live_streams/, async (r) => {
    await espera
    await r.continue()
  })
  await seedSession(page)
  await page.goto('/live')
  await expect(page.getByRole('heading', { name: 'Canais ao vivo' })).toBeVisible()
  await page.waitForTimeout(500)
  await expect(page.getByText('Nenhum canal encontrado.')).toHaveCount(0)
  await expect(page.locator('.skeleton').first()).toBeVisible()
  soltar()
  await expect(page.locator('[data-testid^="live-card"]').first()).toBeVisible()
})

test.describe('TV', () => {
  test.use({ viewport: { width: 960, height: 540 }, userAgent: FIRE_TV })
  for (const rota of ['/live', '/movies']) {
    test(`erro em ${rota}: o foco nasce no "Tentar de novo" e volta ao conteudo depois do OK`, async ({ page }) => {
      await seedSession(page)
      await cair(page)
      await page.goto(rota)
      await expect(tentar(page)).toBeFocused({ timeout: 15_000 })
      await page.unroute('**/api/xtream**')
      await page.keyboard.press('Enter')
      await expect(page.getByRole('alert')).toHaveCount(0)
      await expect(page.locator('#main-content :focus')).toHaveCount(1)
    })
  }
})
