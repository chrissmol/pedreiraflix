import { expect, test } from '@playwright/test'
import { comMarca, login, semMarca } from './helpers'

async function markCurrentProfileKids(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: 'Conta', exact: true }).click()
  await page.getByRole('button', { name: 'Gerenciar perfis' }).click()
  await page.getByRole('button', { name: 'Ajustes' }).click()
  await page.getByLabel('Perfil infantil').check()
  await page.getByRole('button', { name: 'Fechar' }).click()
}

test('a kids profile never sees adult categories, in any list or search', async ({ page }) => {
  await login(page)
  await markCurrentProfileKids(page)
  await page.goto('/movies')
  await expect(page.getByText('Filme Adulto')).toHaveCount(0)
  await expect(page.getByText('Filme Explosivo').first()).toBeVisible()

  await page.goto('/live')
  await expect(page.getByText('Canal Adulto')).toHaveCount(0)

  await page.goto('/search?q=adulto')
  await expect(page.getByText('Filme Adulto')).toHaveCount(0)
  await expect(page.getByText('Canal Adulto')).toHaveCount(0)
})

test('a kids profile is blocked from a direct link into an adult category', async ({ page }) => {
  await login(page)
  await markCurrentProfileKids(page)

  // "Filme Adulto" is stream id 9 in the mock catalog — reached directly, bypassing the filtered list.
  await page.goto('/movies/9')
  await expect(page.getByText('Conteúdo bloqueado para este perfil')).toBeVisible()

  await page.goto('/watch/movie/9')
  await expect(page.getByText('Conteúdo bloqueado para este perfil')).toBeVisible()
  await expect(page.locator('video')).toHaveCount(0)
})

async function enableAdult(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: 'Conta', exact: true }).click()
  await page.getByRole('button', { name: 'Gerenciar perfis' }).click()
  await page.getByRole('button', { name: 'Ajustes' }).click()
  await page.getByLabel('Mostrar conteúdo adulto').click()
  await comMarca(page)
  await page.getByRole('button', { name: 'Tenho 18 anos ou mais' }).click()
  await expect(page.getByLabel('Mostrar conteúdo adulto')).toBeChecked()
  await semMarca(page)
}

test('adult content is hidden by default, in lists, search and direct links', async ({ page }) => {
  await login(page)
  await page.goto('/movies')
  await expect(page.getByText('Filme Explosivo').first()).toBeVisible()
  await expect(page.getByText('Filme Adulto')).toHaveCount(0)
  await page.goto('/live')
  await expect(page.getByText('Canal Adulto')).toHaveCount(0)
  await page.goto('/search?q=adulto')
  await expect(page.getByText('Canal Adulto')).toHaveCount(0)
  await page.goto('/watch/live/901')
  await expect(page.getByText('Conteúdo bloqueado para este perfil')).toBeVisible()
  await expect(page.locator('video')).toHaveCount(0)
})

test('turning on "Mostrar conteúdo adulto" shows it, and turning it off hides it again', async ({ page }) => {
  await login(page)
  await enableAdult(page)
  await page.goto('/movies')
  await expect(page.getByText('Filme Adulto').first()).toBeVisible()
  await page.goto('/live')
  await expect(page.getByText('Canal Adulto')).toBeVisible()

  await page.goto('/profiles')
  await page.getByRole('button', { name: 'Ajustes' }).click()
  await page.getByLabel('Mostrar conteúdo adulto').uncheck()
  await page.goto('/movies')
  await expect(page.getByText('Filme Adulto')).toHaveCount(0)
})

test('with an app PIN, enabling adult content asks for the PIN; a kids profile hides it anyway', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: 'Conta', exact: true }).click()
  await page.getByRole('button', { name: 'Gerenciar perfis' }).click()
  await page.getByRole('button', { name: 'Ajustes' }).click()
  await page.getByPlaceholder('0000').last().fill('1234')
  await page.getByRole('button', { name: 'Definir PIN' }).last().click()
  await page.getByLabel('Mostrar conteúdo adulto').click()
  await page.getByLabel('PIN do app para liberar conteúdo adulto').fill('0000')
  await expect(page.getByText('PIN incorreto')).toBeVisible()
  await page.getByLabel('PIN do app para liberar conteúdo adulto').fill('1234')
  await expect(page.getByLabel('Mostrar conteúdo adulto')).toBeChecked()
  await page.goto('/movies')
  await page.getByLabel('PIN do app', { exact: true }).fill('1234') // pagina aberta de novo: o app volta trancado
  await expect(page.getByText('Filme Adulto').first()).toBeVisible()
})

test('a PIN-protected profile cannot be entered without the correct PIN', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: 'Conta', exact: true }).click()
  await page.getByRole('button', { name: 'Gerenciar perfis' }).click()
  await page.getByRole('button', { name: 'Adicionar perfil' }).click()
  await page.getByPlaceholder('Nome do perfil').fill('Pai')
  await page.getByRole('button', { name: 'Criar' }).click()
  await expect(page.getByText('Pai')).toBeVisible()

  // Set a PIN on the newly created (non-active) profile via its own settings panel. Scoped by
  // data-testid rather than the "Pai" text, which disappears once the settings panel replaces it.
  const card = page.getByTestId(/^profile-card-/).last()
  await card.getByRole('button', { name: 'Ajustes' }).click()
  await card.getByPlaceholder('0000').fill('4321')
  await card.getByRole('button', { name: 'Definir' }).click()
  await expect(card.getByText('PIN ativo')).toBeVisible()
  await card.getByRole('button', { name: 'Fechar' }).click()

  // Wrong PIN doesn't switch. Scoped to the dialog: its own aria-label ("PIN do perfil Pai") also
  // matches the loose getByLabel('PIN') substring search, ambiguous with the input inside it.
  await card.getByRole('button', { name: 'Entrar como Pai' }).click()
  const pinDialog = page.getByRole('dialog')
  await pinDialog.getByLabel('PIN', { exact: true }).fill('0000')
  await expect(page.getByText('PIN incorreto')).toBeVisible()
  await expect(page).toHaveURL(/\/profiles$/)

  // Correct PIN switches and lands on Home.
  await pinDialog.getByLabel('PIN', { exact: true }).fill('4321')
  await expect(page).toHaveURL(/\/$/)
})

test('com o adulto escondido, a lista e o zapping do player pulam os canais adultos', async ({ page }) => {
  await login(page)
  await page.goto('/watch/live/202?name=x&canais=1')
  const lista = page.getByRole('dialog', { name: 'Lista de canais' })
  const vistas: string[] = []
  for (let i = 0; i < 4; i++) {
    await expect(lista.getByRole('listitem').first()).toBeVisible()
    vistas.push((await lista.getByRole('list').innerText()).replace(/\s+/g, ' '))
    await lista.getByRole('button', { name: 'Próxima categoria' }).click()
  }
  expect(vistas.join()).toContain('Futebol HD')
  expect(vistas.join()).toContain('Canal Notícias 24h')
  expect(vistas.join()).not.toContain('Adulto')
})

async function kidsSession(page: import('@playwright/test').Page) {
  await login(page)
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('iptv-profiles')!)
    for (const a of Object.values(saved.state.byAccount) as { profiles: { isKids?: boolean }[] }[]) for (const p of a.profiles) p.isKids = true
    localStorage.setItem('iptv-profiles', JSON.stringify(saved))
  })
}

test('perfil infantil: canal adulto nao abre nem quando o provedor recusa a lista adulta; canal comum abre', async ({ page }) => {
  await kidsSession(page)
  await page.route('**/api/xtream?*get_live_streams*category_id=9*', (r) => r.fulfill({ status: 403, body: 'x' }))
  await page.goto('/watch/live/901')
  await expect(page.getByText('Não deu para conferir')).toBeVisible()
  await expect(page.locator('video')).toHaveCount(0)
  await page.goto('/watch/live/101')
  await expect(page.locator('video')).toHaveCount(1)
})

test('perfil infantil: filme adulto e bloqueado mesmo com category_id numerico no detalhe', async ({ page }) => {
  await kidsSession(page)
  await page.route('**/api/xtream?*get_vod_info*', async (r) => {
    const json = await (await r.fetch()).json()
    json.movie_data.category_id = Number(json.movie_data.category_id)
    await r.fulfill({ json })
  })
  await page.goto('/watch/movie/9')
  await expect(page.getByText('Conteúdo bloqueado para este perfil')).toBeVisible()
  await expect(page.locator('video')).toHaveCount(0)
})

test('PIN do perfil: guardado em hash, e tirar o PIN ou o modo infantil pede o PIN', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: 'Conta', exact: true }).click()
  await page.getByRole('button', { name: 'Gerenciar perfis' }).click()
  const card = page.getByTestId(/^profile-card-/).first()
  await card.getByRole('button', { name: 'Ajustes' }).click()
  await card.getByRole('switch').first().check() // infantil liga sem PIN
  await card.getByPlaceholder('0000').fill('4321')
  await card.getByRole('button', { name: 'Definir' }).click()
  await expect(card.getByText('PIN ativo')).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('iptv-profiles'))).not.toContain('4321')

  // Desligar infantil: PIN errado nao desliga, certo desliga.
  await card.getByRole('switch').first().click({ force: true })
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('PIN', { exact: true }).fill('0000')
  await expect(page.getByText('PIN incorreto')).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancelar' }).click()
  await expect(card.getByRole('switch').first()).toBeChecked()

  // Remover o PIN tambem pede o PIN.
  await card.getByRole('button', { name: 'Remover' }).click()
  await page.getByRole('dialog').getByLabel('PIN', { exact: true }).fill('4321')
  await expect(card.getByText('Sem PIN')).toBeVisible()
})

test('PIN de perfil antigo (texto) continua valendo e vira hash', async ({ page }) => {
  await login(page)
  await page.evaluate(() => {
    const s = JSON.parse(localStorage.getItem('iptv-profiles')!)
    const acc = Object.values(s.state.byAccount)[0] as { profiles: { pin?: string }[] }
    acc.profiles[0].pin = '1357'
    localStorage.setItem('iptv-profiles', JSON.stringify(s))
  })
  await page.reload()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('iptv-profiles'))).toContain('p1:')
  expect(await page.evaluate(() => localStorage.getItem('iptv-profiles'))).not.toContain('1357')
})
