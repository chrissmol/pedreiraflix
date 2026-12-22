import { expect, test } from '@playwright/test'
import { login } from './helpers'

// Reforco dos downloads (08/10): o video e gravado em pedacos enquanto chega (nao inteiro na memoria),
// e falta de espaco vira aviso claro em vez de "falhou".
test('download gravado em varias partes toca inteiro e offline', async ({ page }) => {
  await page.addInitScript(() => ((window as unknown as { __partBytes: number }).__partBytes = 64 * 1024))
  await login(page)
  await page.goto('/movies/1')
  await page.getByRole('button', { name: 'Baixar para ver offline' }).click()
  await expect(page.getByText('Baixado')).toBeVisible({ timeout: 15000 })

  const salvo = await page.evaluate(
    () =>
      new Promise<{ partes: number; temBlob: boolean }>((resolve) => {
        const req = indexedDB.open('pedreiraflix-offline')
        req.onsuccess = () => {
          const tx = req.result.transaction(['downloads', 'parts'])
          const all = tx.objectStore('downloads').getAll()
          const n = tx.objectStore('parts').count()
          tx.oncomplete = () => resolve({ partes: n.result, temBlob: all.result.some((r) => r.blob) })
        }
      }),
  )
  expect(salvo.partes).toBeGreaterThan(3)
  expect(salvo.temBlob).toBe(false)

  await page.route('**/api/**', (route) => route.abort())
  await page.goto('/downloads')
  await page.getByRole('button', { name: 'Filme Explosivo Filme' }).click()
  await page.waitForFunction(() => {
    const v = document.querySelector('video') as HTMLVideoElement | null
    return !!v && v.currentTime > 1
  }, { timeout: 15000 })
})

test('sem espaco no aparelho avisa em vez de baixar', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.storage, 'estimate', { value: async () => ({ usage: 1000, quota: 1024 }) })
  })
  await login(page)
  await page.goto('/movies/1')
  await page.getByRole('button', { name: 'Baixar para ver offline' }).click()
  await expect(page.getByRole('button', { name: /Sem espaço no aparelho/ })).toBeVisible({ timeout: 15000 })
})

test('disco que desfaz a gravacao no fim (commit) e falha, nao video com buraco', async ({ page }) => {
  await login(page)
  await page.goto('/movies/1')
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      const req = put.apply(this, args)
      if (this.name === 'parts') req.addEventListener('success', () => this.transaction.abort())
      return req
    }
  })
  await page.getByRole('button', { name: 'Baixar para ver offline' }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'Falhou' })).toBeVisible({ timeout: 15000 })
  await expect(page.getByText('Baixado')).toHaveCount(0)
})

test('excluir o perfil apaga os videos e o historico que eram so dele', async ({ page }) => {
  await login(page)
  await page.goto('/profiles')
  await page.getByRole('button', { name: 'Adicionar perfil' }).click()
  await page.getByPlaceholder('Nome do perfil').fill('Pai')
  await page.getByRole('button', { name: 'Criar' }).click()
  await page.getByRole('button', { name: 'Entrar como Pai' }).click()
  await page.goto('/movies/1')
  await page.getByRole('button', { name: 'Baixar para ver offline' }).click()
  await expect(page.getByText('Baixado')).toBeVisible({ timeout: 15000 })
  await page.getByRole('button', { name: 'Minha lista' }).click()

  await page.goto('/profiles')
  const id = (await page.getByTestId(/^profile-card-/).last().getAttribute('data-testid'))!.replace('profile-card-', '')
  const sobrou = () =>
    page.evaluate(
      (perfil) =>
        new Promise<string>((resolve) => {
          const req = indexedDB.open('pedreiraflix-offline')
          req.onsuccess = () => {
            const tx = req.result.transaction(['downloads', 'parts'])
            const d = tx.objectStore('downloads').count()
            const p = tx.objectStore('parts').count()
            tx.oncomplete = () => {
              req.result.close()
              resolve(`${d.result > 0} ${p.result > 0} ${(localStorage.getItem('iptv-library') ?? '').includes(perfil)}`)
            }
          }
        }),
      id,
    )
  expect(await sobrou()).toBe('true true true')
  await page.getByRole('button', { name: 'Excluir' }).last().click()
  await page.getByRole('dialog').getByRole('button', { name: 'Excluir' }).click()
  await expect.poll(sobrou).toBe('false false false')
})
