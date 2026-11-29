import { test, expect } from '@playwright/test'
import { seedSession } from './helpers'

// Com a barra de progresso focada (depois de clicar nela), as setas pulavam 1 s (passo nativo do <input range>) em vez de 10 s.
test('com a barra de progresso focada, as setas pulam 10 s', async ({ page }) => {
  await seedSession(page)
  await page.goto('/movies/1')
  await page.getByRole('button', { name: 'Assistir' }).click()
  const video = page.locator('video')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0.5)).toBe(true)
  await page.keyboard.press('k')
  const bar = page.getByRole('slider', { name: 'Progresso' })
  await bar.focus()
  const t0 = await video.evaluate((v: HTMLVideoElement) => v.currentTime)
  await page.keyboard.press('ArrowRight')
  const t1 = await video.evaluate((v: HTMLVideoElement) => v.currentTime)
  expect(Math.round(t1 - t0)).toBe(10)
  await page.keyboard.press('ArrowLeft')
  const t2 = await video.evaluate((v: HTMLVideoElement) => v.currentTime)
  expect(Math.round(t1 - t2)).toBe(10)
})
