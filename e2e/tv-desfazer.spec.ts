import { expect, test, type Page } from '@playwright/test'
import { seedSession } from './helpers'

// Conferencia seta a seta de 23/12: a seta oposta desfaz o passo (baixo e cima voltam ao mesmo botao), e o Guia nao esconde
// o foco atras da coluna de canais.
test.use({
  userAgent: 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36',
  viewport: { width: 960, height: 540 },
})

test.beforeEach(async ({ page }) => {
  await seedSession(page)
})

const nome = (page: Page) =>
  page.evaluate(() => {
    const a = document.activeElement as HTMLElement
    return (a.getAttribute('aria-label') || a.getAttribute('placeholder') || a.textContent || '').trim().replace(/\s+/g, ' ')
  })
const tecla = async (page: Page, k: string, vezes = 1) => {
  for (let i = 0; i < vezes; i++) {
    await page.keyboard.press(k)
    await page.waitForTimeout(300)
  }
}

test('TV Perfis: de volta do campo PIN o foco refaz o caminho da descida, sem pular para "Adicionar perfil"', async ({ page }) => {
  await page.goto('/profiles')
  await expect.poll(() => nome(page)).toBe('Entrar como demo')
  const ida = ['Entrar como demo']
  for (let i = 0; i < 8 && (await nome(page)) !== 'PIN de 4 dígitos'; i++) {
    await tecla(page, 'ArrowDown')
    ida.push(await nome(page))
  }
  expect(ida.at(-1)).toBe('PIN de 4 dígitos') // a quantidade de passos depende da fonte; o caminho de volta, nao
  const volta: string[] = []
  for (let i = 1; i < ida.length; i++) {
    await tecla(page, 'ArrowUp')
    volta.push(await nome(page))
  }
  expect(volta).toEqual(ida.slice(0, -1).reverse())
})

test('TV Busca: de "Limpar busca" para o resultado e de volta ao mesmo botao', async ({ page }) => {
  await page.goto('/search?q=fil')
  await expect(page.getByRole('button', { name: 'Limpar busca' })).toBeVisible()
  await expect.poll(() => page.locator('#main-content [data-spatial]').count()).toBeGreaterThan(0)
  await page.getByRole('button', { name: 'Limpar busca' }).focus()
  await tecla(page, 'ArrowDown')
  expect(await nome(page)).toContain('Filme')
  await tecla(page, 'ArrowUp')
  expect(await nome(page)).toBe('Limpar busca')
})

test('TV Diagnostico: cima desfaz cada passo de baixo, ate o primeiro botao', async ({ page }) => {
  await page.goto('/diagnostico')
  await expect.poll(() => nome(page)).toBe('Testar agora')
  const ida: string[] = []
  for (let i = 0; i < 4; i++) {
    await tecla(page, 'ArrowDown')
    ida.push(await nome(page))
  }
  const volta: string[] = []
  for (let i = 0; i < 3; i++) {
    await tecla(page, 'ArrowUp')
    volta.push(await nome(page))
  }
  expect(volta).toEqual(ida.slice(0, 3).reverse())
  await tecla(page, 'ArrowUp')
  expect(await nome(page)).toBe('Testar agora')
})

test('TV Player ao vivo: Voltar, Rapido e Play andam em fila nas duas direcoes', async ({ page }) => {
  await page.goto('/watch/live/101?name=Canal')
  await expect(page.getByRole('button', { name: 'Lista de canais' })).toBeAttached()
  await page.keyboard.press('Enter')
  await tecla(page, 'ArrowUp', 2)
  expect(await nome(page)).toBe('Voltar')
  await tecla(page, 'ArrowDown')
  expect(await nome(page)).toBe('Rápido')
  await tecla(page, 'ArrowDown')
  expect(await nome(page)).toBe('Play/Pause')
})

test('TV Guia: o foco nunca fica atras da coluna de canais e a esquerda do nome do canal vai ao menu', async ({ page }) => {
  await page.goto('/guide')
  await expect(page.getByTestId('epg-row-101')).toBeVisible()
  const canal = page.getByRole('button', { name: /Canal Notícias/ }).first()
  await canal.focus()
  const colunaDireita = await page.evaluate(() => document.activeElement!.getBoundingClientRect().right)
  await tecla(page, 'ArrowRight', 4) // rola o grid para a direita
  let passos = 0
  while ((await nome(page)).startsWith('Programa') && passos++ < 8) {
    await tecla(page, 'ArrowLeft')
    if ((await nome(page)).startsWith('Programa')) await expect.poll(() => page.evaluate(() => document.activeElement!.getBoundingClientRect().left)).toBeGreaterThanOrEqual(colunaDireita - 2)
  }
  // Da coluna de canais so resta o menu: nunca um programa rolado para tras dela.
  expect(await page.evaluate(() => !!document.activeElement?.closest('header') || !!document.activeElement?.closest('[data-testid^="epg-row"]'))).toBe(true)
  if (!(await page.evaluate(() => !!document.activeElement?.closest('header')))) await tecla(page, 'ArrowLeft')
  expect(await page.evaluate(() => !!document.activeElement?.closest('header'))).toBe(true)
})
