import { expect, test, type Page } from '@playwright/test'
import { login, MOCK, seedSession } from './helpers'

const PLAYLIST_URL = `${MOCK.baseUrl}/playlist.m3u`

async function abrirTrocarConta(page: Page) {
  await page.getByRole('button', { name: 'Conta', exact: true }).click()
  await page.getByRole('button', { name: 'Trocar conta' }).click()
  await expect(page.getByRole('heading', { name: 'Escolha uma conta salva' })).toBeVisible()
}

test('Trocar conta: vai para a outra conta sem sair e volta sem baixar o catalogo de novo', async ({ page }) => {
  const vodCalls: string[] = []
  page.on('request', (req) => {
    if (req.url().includes('action=get_vod_streams')) vodCalls.push(req.url())
  })
  await login(page)
  await page.getByRole('link', { name: 'Filmes' }).click()
  // Ate a pagina nova aparecer a Inicio continua na tela, e ela mostra o mesmo filme em duas fileiras (strict mode).
  await expect(page.getByRole('heading', { name: 'Filmes', level: 1 })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Filme Explosivo Filme' }).first()).toBeVisible()
  await expect(page.getByText('Carregando filmes:')).toHaveCount(0)
  const primeiraCarga = vodCalls.length
  expect(primeiraCarga).toBeGreaterThan(0)

  // "Continuar na conta atual" volta para onde estava, ainda logado.
  await abrirTrocarConta(page)
  await page.getByRole('button', { name: 'Continuar na conta atual' }).click()
  await expect(page).toHaveURL(/\/movies$/)

  // Segunda conta (playlist M3U), entrando pelo "Trocar conta".
  await abrirTrocarConta(page)
  await page.getByRole('button', { name: '+ Usar outra conta' }).click()
  await page.getByRole('button', { name: 'Link M3U' }).click()
  await page.getByLabel('Link da playlist M3U').fill(PLAYLIST_URL)
  await page.getByRole('button', { name: 'Entrar', exact: true }).click()
  await expect(page).toHaveURL(/\/$/)
  await page.goto('/movies')
  await expect(page.getByText('Filme M3U Teste').first()).toBeVisible()
  await expect(page.getByText('Filme Explosivo')).toHaveCount(0)

  // De volta a primeira: o catalogo dela continua guardado, nada de baixar de novo.
  await abrirTrocarConta(page)
  await page.getByTestId('saved-accounts').getByRole('button', { name: new RegExp(MOCK.username) }).first().click()
  await expect(page).toHaveURL(/\/$/)
  await page.getByRole('link', { name: 'Filmes' }).click()
  // Ate a pagina nova aparecer a Inicio continua na tela, e ela mostra o mesmo filme em duas fileiras (strict mode).
  await expect(page.getByRole('heading', { name: 'Filmes', level: 1 })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Filme Explosivo Filme' }).first()).toBeVisible()
  await expect(page.getByText('Filme M3U Teste')).toHaveCount(0)
  expect(vodCalls.length).toBe(primeiraCarga)
})

test.describe('TV', () => {
  test.use({
    userAgent: 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36',
    viewport: { width: 960, height: 540 },
  })

  test('TV: Trocar conta abre com OK e a conta salva entra com OK', async ({ page }) => {
    // Na TV os campos so aceitam texto depois do OK: entra pela sessao e pela conta salva ja gravadas.
    await seedSession(page)
    await page.addInitScript((creds) => {
      const account = { id: `xtream|${creds.baseUrl}|${creds.username}`, lastUsedAt: 1, credentials: { type: 'xtream', ...creds } }
      localStorage.setItem('iptv-accounts', JSON.stringify({ state: { accounts: [account] }, version: 1 }))
    }, MOCK)
    await page.goto('/')
    await page.getByRole('button', { name: 'Conta', exact: true }).focus()
    await page.keyboard.press('Enter')
    const trocar = page.getByRole('button', { name: 'Trocar conta' })
    await expect(trocar).toBeVisible()
    for (let i = 0; i < 20 && !(await trocar.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('ArrowDown')
    await expect(trocar).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { name: 'Escolha uma conta salva' })).toBeVisible()
    const conta = page.getByTestId('saved-accounts').getByRole('button', { name: new RegExp(MOCK.username) }).first()
    await conta.focus()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/$/)
  })

  test('TV: o lapis abre Editar conta e todos os campos, Salvar e Cancelar ficam na ordem certa do foco', async ({ page }) => {
    await seedSession(page)
    await page.addInitScript((creds) => {
      const account = { id: `xtream|${creds.baseUrl}|${creds.username}`, lastUsedAt: 1, credentials: { type: 'xtream', ...creds } }
      localStorage.setItem('iptv-accounts', JSON.stringify({ state: { accounts: [account] }, version: 1 }))
    }, MOCK)
    await page.goto('/')
    await page.getByRole('button', { name: 'Conta', exact: true }).focus()
    await page.keyboard.press('Enter')
    const trocar = page.getByRole('button', { name: 'Trocar conta' })
    for (let i = 0; i < 20 && !(await trocar.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { name: 'Escolha uma conta salva' })).toBeVisible()
    await page.getByRole('button', { name: new RegExp(`Renomear conta ${MOCK.username}`) }).focus()
    await page.keyboard.press('Enter')
    const form = page.getByTestId('edit-account')
    await expect(form).toBeVisible()
    // A tela de login fica fora do Layout: la a TV anda pelo foco nativo (D-pad), igual ao formulario de entrar. O Tab
    // segue a mesma ordem do DOM, entao prova que nao falta nem sobra parada entre o primeiro campo e Cancelar.
    await page.locator('#edit-name').focus()
    for (const alvo of [page.locator('#edit-server'), page.locator('#edit-user'), page.locator('#edit-pass'), form.getByRole('button', { name: 'Mostrar senha' }), form.getByRole('button', { name: 'Salvar' }), form.getByRole('button', { name: 'Cancelar' })]) {
      await page.keyboard.press('Tab')
      await expect(alvo).toBeFocused()
    }
  })
})

async function esquecerContas(page: Page, qtd: number) {
  await abrirTrocarConta(page)
  for (let i = 0; i < qtd; i++) {
    await page.getByRole('button', { name: /^Esquecer conta/ }).first().click()
    await page.getByRole('dialog').getByRole('button', { name: 'Esquecer' }).click()
  }
}

test('Esquecer a ultima conta salva mostra o formulario de conectar, sem recarregar', async ({ page }) => {
  await login(page)
  await esquecerContas(page, 1)
  await expect(page.getByRole('heading', { name: 'Conecte sua conta ou lista' })).toBeVisible()
  await expect(page.getByLabel('Endereço do servidor')).toBeVisible()
})

test('Esquecer so uma de duas contas continua na lista das salvas', async ({ page }) => {
  await login(page)
  await abrirTrocarConta(page)
  await page.getByRole('button', { name: '+ Usar outra conta' }).click()
  await page.getByRole('button', { name: 'Link M3U' }).click()
  await page.getByLabel('Link da playlist M3U').fill(PLAYLIST_URL)
  await page.getByRole('button', { name: 'Entrar', exact: true }).click()
  await expect(page).toHaveURL(/\/$/)
  await esquecerContas(page, 1)
  await expect(page.getByRole('heading', { name: 'Escolha uma conta salva' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Esquecer conta/ })).toHaveCount(1)
})

test.describe('TV esquecer', () => {
  test.use({
    userAgent: 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36',
    viewport: { width: 960, height: 540 },
  })
  test('TV: esquecer a ultima conta com OK cai no formulario de conectar', async ({ page }) => {
    await seedSession(page)
    await page.addInitScript((creds) => {
      const account = { id: `xtream|${creds.baseUrl}|${creds.username}`, lastUsedAt: 1, credentials: { type: 'xtream', ...creds } }
      localStorage.setItem('iptv-accounts', JSON.stringify({ state: { accounts: [account] }, version: 1 }))
    }, MOCK)
    await page.goto('/')
    await page.getByRole('button', { name: 'Conta', exact: true }).focus()
    await page.keyboard.press('Enter')
    const trocar = page.getByRole('button', { name: 'Trocar conta' })
    for (let i = 0; i < 20 && !(await trocar.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: /^Esquecer conta/ }).focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Cancelar' })).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { name: 'Conecte sua conta ou lista' })).toBeVisible()
    await expect(page.getByLabel('Endereço do servidor')).toBeVisible()
    await page.keyboard.press('ArrowDown')
    await expect(page.locator(':focus')).toBeVisible()
  })
})

test.describe('TV login sem rolagem', () => {
  for (const [w, h] of [[960, 540], [1920, 1080]]) {
    test(`TV ${w}x${h}: o Entrar aparece sem rolar, em cada metodo`, async ({ browser }) => {
      const ctx = await browser.newContext({
        userAgent: 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36',
        viewport: { width: w, height: h },
      })
      const page = await ctx.newPage()
      await page.goto('/login')
      await page.getByRole('button', { name: 'Digitar usuário e senha' }).click() // a TV abre no QR
      for (const metodo of ['Usuário/senha', 'Link M3U', 'Arquivo M3U']) {
        await page.getByRole('button', { name: metodo }).click()
        const folga = await page.evaluate(() => {
          const m = document.querySelector('main')!
          const b = [...m.querySelectorAll('button')].find((x) => x.textContent?.trim() === 'Entrar')!
          return { rola: m.scrollHeight - m.clientHeight, fundo: innerHeight - b.getBoundingClientRect().bottom }
        })
        expect(folga.rola, metodo).toBeLessThanOrEqual(0)
        expect(folga.fundo, metodo).toBeGreaterThan(0)
      }
      await ctx.close()
    })
  }
})
