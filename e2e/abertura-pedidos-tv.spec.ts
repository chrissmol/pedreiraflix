import { expect, test, type Page } from '@playwright/test'
import { seedSession } from './helpers'

// TV: descer pelas fileiras ate o fim carrega as proximas categorias sem perder nem pular o foco (abertura em janela de 6).
test.use({
  userAgent: 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36',
  viewport: { width: 960, height: 540 },
})

const linha = (page: Page) =>
  page.evaluate(() => {
    const a = document.activeElement as HTMLElement
    const f = a.closest('[data-row]')
    return { fileira: f ? [...document.querySelectorAll('[data-row]')].indexOf(f) : -1, total: document.querySelectorAll('[data-row]').length }
  })

test('TV Filmes: seta para baixo ate o fim carrega mais categorias e o foco anda uma fileira por vez', async ({ page }) => {
  await seedSession(page)
  let itens = 0
  await page.route('**/api/xtream**', (route) => {
    const q = new URL(route.request().url()).searchParams
    const action = q.get('action')
    if (action === 'get_vod_categories') return route.fulfill({ json: Array.from({ length: 20 }, (_, i) => ({ category_id: String(300 + i), category_name: `Cat ${i}` })) })
    if (action === 'get_vod_streams') {
      itens++
      const c = Number(q.get('category_id'))
      return route.fulfill({ json: Array.from({ length: 6 }, (_, i) => ({ stream_id: c * 100 + i, name: `Filme ${c}-${i}`, category_id: String(c), rating: '7', added: '1700000000', year: '2021', stream_icon: '', container_extension: 'mp4' })) })
    }
    return route.fallback()
  })
  await page.goto('/movies')
  await expect(page.getByRole('button', { name: 'Filtros' })).toBeFocused()
  await expect.poll(() => linha(page).then((l) => l.total)).toBeGreaterThanOrEqual(6)
  await page.keyboard.press('ArrowDown')
  let anterior = (await linha(page)).fileira
  expect(anterior).toBe(0)
  for (let i = 0; i < 24; i++) {
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(400)
    const l = await linha(page)
    if (l.fileira === anterior) break // fim das fileiras
    expect(l.fileira).toBe(anterior + 1) // nunca pula nem perde o foco
    anterior = l.fileira
  }
  expect(anterior).toBeGreaterThan(6) // passou da primeira leva: as proximas categorias entraram
  expect(itens).toBeGreaterThan(6)
})
