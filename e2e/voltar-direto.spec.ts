import { expect, test } from '@playwright/test'
import { seedSession } from './helpers'

// Tela aberta direto (link, favorito, fileira do Google TV): nao ha tela anterior, e o Voltar nao podia ser um beco.
test('Voltar do player aberto por link direto vai para a pagina do titulo', async ({ page }) => {
  await seedSession(page)
  await page.goto('/watch/movie/1?ext=mp4&name=Filme')
  await page.getByRole('button', { name: 'Voltar', exact: true }).first().click()
  await expect(page).toHaveURL(/\/movies\/1$/)
})

test('Sair do mosaico aberto por link direto vai para Canais', async ({ page }) => {
  await seedSession(page)
  await page.goto('/mosaico?n=2&c=')
  await page.getByRole('button', { name: 'Sair do mosaico' }).click()
  await expect(page).toHaveURL(/\/live$/)
})

test('perfil infantil: sem resposta do provedor, o player avisa e deixa voltar em vez de carregar para sempre', async ({ page }) => {
  await seedSession(page)
  await page.goto('/profiles')
  await page.getByRole('button', { name: 'Ajustes' }).click()
  await page.getByRole('switch', { name: 'Perfil infantil' }).check()
  await page.route(/get_series_info/, (route) => route.fulfill({ status: 500, body: '' }))
  await page.goto('/watch/series/5011?ext=mp4&name=X&seriesId=50')
  await expect(page.getByText(/Não deu para conferir/)).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Voltar', exact: true }).click()
  await expect(page).toHaveURL(/\/series\/50$/)
})
