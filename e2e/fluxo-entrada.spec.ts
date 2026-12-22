import { expect, test, type Page } from '@playwright/test'
import { MOCK, seedSession } from './helpers'

const conta = { id: `xtream|${MOCK.baseUrl}|${MOCK.username}`, lastUsedAt: 1, credentials: { type: 'xtream', ...MOCK } }
const TV = {
  userAgent: 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36',
  viewport: { width: 960, height: 540 },
}
const gravar = (page: Page, chave: string, state: object, version = 0) =>
  page.addInitScript(([k, v]) => localStorage.setItem(k, v), [chave, JSON.stringify({ state, version })] as const)

test('PIN do app: nada do app existe por baixo, nem com Tab', async ({ page }) => {
  await seedSession(page)
  await gravar(page, 'iptv-app-lock', { pin: '1234' })
  await page.goto('/')
  await expect(page.getByLabel('PIN do app')).toBeFocused()
  await expect(page.locator('#main-content')).toHaveCount(0)
  await page.getByLabel('PIN do app').fill('1234')
  await expect(page.locator('#main-content')).toBeVisible()
})

test('Esquecer conta pergunta antes; Cancelar mantem a conta', async ({ page }) => {
  await gravar(page, 'iptv-accounts', { accounts: [conta] }, 1)
  await page.goto('/login')
  await page.getByRole('button', { name: /^Esquecer conta/ }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Cancelar' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Esquecer conta/ })).toBeVisible()
})

test('filme comecado: Continuar com o que falta, e Do inicio recomeca do zero', async ({ page }) => {
  await seedSession(page)
  await page.goto('/movies/1')
  await expect(page.getByRole('button', { name: 'Assistir' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Do início' })).toHaveCount(0)
  await page.evaluate(() => {
    const perfis = JSON.parse(localStorage['iptv-profiles']).state
    const acc = Object.keys(perfis.byAccount)[0]
    const perfil = perfis.byAccount[acc].profiles[0].id
    const lib = JSON.parse(localStorage['iptv-library'] ?? '{"state":{},"version":0}')
    const p = { kind: 'movie', id: 1, name: 'Filme', positionSeconds: 9, durationSeconds: 20, updatedAt: Date.now() }
    for (const dono of [perfil, `${acc}:${perfil}`]) lib.state.progress = { ...lib.state.progress, [`${dono}:movie-1`]: p }
    localStorage['iptv-library'] = JSON.stringify(lib)
  })
  await page.reload()
  await expect(page.getByRole('button', { name: /^Continuar/ })).toBeVisible()
  await page.getByRole('button', { name: 'Do início' }).click()
  await expect(page).toHaveURL(/\/watch\/movie\/1/)
  const inicio = await page.locator('video').evaluate(async (v: HTMLVideoElement) => {
    while (!v.played.length) await new Promise((r) => v.addEventListener('timeupdate', r, { once: true }))
    return v.played.start(0)
  })
  expect(inicio).toBeLessThan(3)
})

test.describe('TV', () => {
  test.use(TV)

  test('TV: PIN do app aceita os numeros direto e as setas nao saem dele', async ({ page }) => {
    await seedSession(page)
    await gravar(page, 'iptv-app-lock', { pin: '1234' })
    await page.goto('/')
    const pin = page.getByLabel('PIN do app')
    await expect(pin).toBeFocused()
    for (const seta of ['ArrowDown', 'ArrowRight', 'ArrowUp']) await page.keyboard.press(seta)
    await expect(pin).toBeFocused()
    await page.keyboard.type('1234')
    await expect(page.locator('#main-content')).toBeVisible()
  })

  test('TV: login so com setas e OK, da conta salva ao QR e de volta', async ({ page }) => {
    await gravar(page, 'iptv-accounts', { accounts: [conta] }, 1)
    await page.goto('/login')
    const entrar = page.getByTestId('saved-accounts').getByRole('button').first()
    await expect(entrar).toBeFocused() // ja abre com o foco na conta
    await page.keyboard.press('ArrowRight')
    await expect(page.getByRole('button', { name: /^Renomear conta/ })).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(page.getByRole('button', { name: /^Esquecer conta/ })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('button', { name: '+ Usar outra conta' })).toBeFocused()
    await page.keyboard.press('Enter')
    const digitar = page.getByRole('button', { name: 'Digitar usuário e senha' })
    const voltar = page.getByRole('button', { name: 'Voltar às contas salvas' })
    await expect(voltar).toBeInViewport({ ratio: 1 })
    await expect(digitar.or(voltar).and(page.locator(':focus'))).toHaveCount(1)
    await page.keyboard.press('ArrowUp')
    await expect(digitar).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByLabel('Endereço do servidor')).toBeVisible()
    await page.getByRole('button', { name: 'Entrar com o celular (QR code)' }).focus()
    await page.keyboard.press('Enter')
    await expect(digitar).toBeVisible()
    await voltar.focus()
    await page.keyboard.press('Enter')
    await expect(entrar).toBeVisible()
    await page.keyboard.press('ArrowUp')
    await expect(page.locator('main :focus')).toHaveCount(1)
  })
})
