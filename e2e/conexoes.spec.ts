import { expect, test } from '@playwright/test'
import { login, seedSession } from './helpers'

// Pedido do Christian (07/10): sem poder assistir por causa do limite de telas do provedor, sem ver o motivo.
// O login do Xtream ja traz "conexoes ativas / maximo"; o menu da conta passa a mostrar.
// Depois do login a pagina inicial carrega por lazy-load e recria a barra do topo; um clique que cai nessa janela
// abre o menu e ele some junto. Mediu-se: 5 falhas em 30 execucoes, sempre com o menu fechado. Entao o teste
// clica de novo ate o menu ficar aberto.
async function openAccountMenu(page: import('@playwright/test').Page) {
  const menu = page.getByRole('dialog', { name: 'Menu da conta' })
  await expect(async () => {
    if (!(await menu.isVisible())) await page.getByRole('button', { name: 'Conta', exact: true }).click()
    await expect(menu).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 15_000 })
}

async function mockConnections(page: import('@playwright/test').Page, sequence: number[]) {
  let calls = 0
  let telasCalls = 0
  // Os outros aparelhos do app estao tocando de verdade: o app confirma o mesmo numero do provedor.
  await page.route('**/api/telas', (route) => (route.request().method() === 'GET' ? route.fulfill({ json: { n: sequence[Math.min(++telasCalls, sequence.length - 1)] } }) : route.fallback()))
  await page.route(/\/api\/xtream\?(?!.*action=)/, async (route) => {
    const res = await route.fetch()
    const json = await res.json()
    json.user_info.active_cons = String(sequence[Math.min(calls++, sequence.length - 1)])
    json.user_info.max_connections = '2'
    await route.fulfill({ response: res, json })
  })
}

test('o menu da conta mostra quantas telas estao em uso', async ({ page }) => {
  await mockConnections(page, [1])
  await login(page)
  await openAccountMenu(page)
  const box = page.getByTestId('conexoes')
  await expect(box).toContainText('Telas em uso: 1 de 2')
  await expect(box).not.toContainText('Limite cheio')
})

test('limite cheio avisa, e abrir o menu atualiza o numero', async ({ page }) => {
  // Login vê 1 de 2; quando o menu abre e atualiza, outro aparelho ja ligou: 2 de 2.
  await mockConnections(page, [1, 2])
  await login(page)
  await openAccountMenu(page)
  const box = page.getByTestId('conexoes')
  await expect(box).toContainText('Telas em uso: 2 de 2')
  await expect(box).toContainText('Limite cheio')
})

// Chris (29/11): "3 telas em uso" sem nenhuma tela dele tocando. O provedor demora a soltar conexao antiga; o app sabe
// que nenhum player dele esta tocando e nao mostra 3 em uso nem "limite cheio".
test('provedor conta telas antigas mas o app nao tem nenhuma tocando: nao mostra telas em uso', async ({ page }) => {
  // Fixo em 0: o servidor de teste e compartilhado e guarda por 90 s os sinais dos players de testes anteriores.
  await page.route('**/api/telas', (route) => route.fulfill({ json: { n: 0 } }))
  await page.route(/\/api\/xtream\?(?!.*action=)/, async (route) => {
    const res = await route.fetch()
    const json = await res.json()
    json.user_info.active_cons = '3'
    json.user_info.max_connections = '3'
    await route.fulfill({ response: res, json })
  })
  await login(page)
  await openAccountMenu(page)
  const box = page.getByTestId('conexoes')
  await expect(box).toContainText('Telas em uso: 0 de 3')
  await expect(box).toContainText('O provedor ainda conta 3 a mais')
  await expect(box).not.toContainText('Limite cheio')
})

test('player tocando avisa que e uma tela e ao sair avisa que parou', async ({ page }) => {
  const avisos: number[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/api/telas')) avisos.push(JSON.parse(r.postData() ?? '{}').n)
  })
  await seedSession(page)
  await page.goto('/movies/1')
  await page.getByRole('button', { name: 'Assistir' }).click()
  await expect.poll(() => avisos, { timeout: 15000 }).toEqual([1])
  await page.getByRole('button', { name: 'Voltar', exact: true }).click()
  await expect.poll(() => avisos, { timeout: 15000 }).toEqual([1, 0])
  // O servidor soma o que os aparelhos avisaram.
  const key = 'a'.repeat(64)
  const post = (d: string, n: number) => page.request.post('/api/telas', { headers: { 'x-sync-key': key }, data: { d, n } })
  await post('aparelho-um', 1)
  await post('aparelho-dois', 2)
  expect(await (await page.request.get('/api/telas', { headers: { 'x-sync-key': key } })).json()).toEqual({ n: 3 })
  await post('aparelho-um', 0)
  expect(await (await page.request.get('/api/telas', { headers: { 'x-sync-key': key } })).json()).toEqual({ n: 2 })
})
