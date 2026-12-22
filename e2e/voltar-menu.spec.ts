import { expect, test, type Page } from '@playwright/test'
import { seedSession } from './helpers'

// Voltar do Android (celular e Fire TV) e do navegador: o app so recebe history.back(), sem tecla. Com menu, painel ou
// dialogo aberto ele trocava a pagina por baixo e deixava o menu aberto em cima.
const semMarca = (page: Page) => page.waitForFunction(() => !history.state?.pfMenu)
const comMarca = (page: Page, n = 1) => page.waitForFunction((n) => history.state?.pfMenu === n, n)

test.beforeEach(async ({ page }) => {
  await seedSession(page)
  await page.goto('/')
  await page.getByRole('link', { name: 'Filmes', exact: true }).filter({ visible: true }).first().click()
  await expect(page).toHaveURL(/\/movies$/)
})

test('Voltar fecha o menu da conta; ir por um item dele nao deixa passo sobrando', async ({ page }) => {
  const conta = page.getByRole('button', { name: 'Conta', exact: true })
  const menu = page.getByRole('dialog', { name: /conta/i })
  await conta.click()
  await comMarca(page)
  await page.goBack()
  await expect(menu).toHaveCount(0)
  await expect(page).toHaveURL(/\/movies$/)
  await conta.click()
  await comMarca(page)
  await page.keyboard.press('Escape')
  await semMarca(page)
  await conta.click()
  await comMarca(page)
  await menu.getByRole('link').or(menu.getByRole('button')).filter({ hasText: /perfis/i }).first().click()
  await expect(page).toHaveURL(/\/profiles$/)
  await page.goBack()
  await expect(page).toHaveURL(/\/movies$/)
  await page.goBack()
  await expect(page).toHaveURL(/:\d+\/$/)
})

test('Voltar nos Filtros: primeiro a lista, depois o painel, e a categoria escolhida continua', async ({ page }) => {
  const painel = page.getByRole('dialog', { name: 'Filtros' })
  await page.getByRole('button', { name: 'Filtros' }).click()
  await comMarca(page)
  await painel.getByRole('button', { name: 'Categoria', exact: true }).click()
  await comMarca(page, 2)
  await page.getByRole('option', { name: 'Ação', exact: true }).click()
  await comMarca(page)
  await expect(page).toHaveURL(/category=/)
  await painel.getByRole('button', { name: 'Ano', exact: true }).click()
  await comMarca(page, 2)
  await page.goBack()
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await expect(painel).toBeVisible()
  await page.goBack()
  await expect(painel).toHaveCount(0)
  await expect(page).toHaveURL(/\/movies\?category=/)
  await page.goBack()
  await expect(page).toHaveURL(/:\d+\/$/)
})

test('trocar a pagina inteira logo depois de fechar um menu nao e cancelado', async ({ page }) => {
  await page.getByRole('button', { name: 'Conta', exact: true }).click()
  await comMarca(page)
  await page.evaluate(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    location.assign('/series')
  })
  await expect(page).toHaveURL(/\/series$/)
  await expect(page.getByRole('heading', { name: 'Séries', level: 1 })).toBeVisible()
})

test.describe('TV', () => {
  test.use({
    userAgent: 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36',
    viewport: { width: 960, height: 540 },
  })

  test('TV: OK em Renomear, OK no campo, digitar e OK troca o nome do perfil', async ({ page }) => {
    await page.goto('/profiles')
    await page.getByRole('button', { name: 'Renomear' }).focus()
    await page.keyboard.press('Enter')
    const campo = page.locator('[data-testid^=profile-card] input')
    await expect(campo).toBeFocused()
    await page.keyboard.press('Enter') // libera o teclado da TV
    await expect(campo).toBeEditable()
    await campo.selectText()
    await page.keyboard.type('Zeca')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('button', { name: 'Entrar como Zeca' })).toBeVisible()
    await expect(page.locator('[data-testid^=profile-card] button:focus')).toHaveCount(1) // o foco nao some com o campo
  })

  test('TV: abrir e fechar os Ajustes do perfil deixa o foco no cartao', async ({ page }) => {
    await page.goto('/profiles')
    await page.getByRole('button', { name: 'Ajustes' }).last().focus()
    await page.keyboard.press('Enter')
    await expect(page.locator('[data-testid^=profile-card] :focus')).toHaveCount(1)
    await page.getByRole('button', { name: 'Fechar' }).focus()
    await page.keyboard.press('Enter')
    // O mais perto do Fechar: Renomear ou Ajustes, conforme a largura da fonte.
    await expect(page.locator('[data-testid^=profile-card] button:focus')).toHaveText(/Renomear|Ajustes/)
  })
})
