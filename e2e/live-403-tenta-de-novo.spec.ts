import { expect, test } from '@playwright/test'
import { seedSession } from './helpers'

// Canal popular recusado na hora (02/12): o 403 que nao e limite de telas passava a erro seco; agora ao vivo tenta de novo sozinho.
test('ao vivo: 403 passageiro do provedor e retentado sozinho e o canal toca', async ({ page }) => {
  await seedSession(page)
  await page.clock.install()
  let recusas = 0
  await page.route('**/api/stream*', (route) => (recusas++ < 9 ? route.fulfill({ status: 403, contentType: 'text/plain', body: 'blocked' }) : route.continue()))
  await page.goto('/watch/live/101?name=Canal%20Not%C3%ADcias%2024h')
  await expect(page.getByText(/O provedor recusou este vídeo \(HTTP 403\)/)).toBeVisible()
  await expect(page.getByText(/tentando de novo sozinho/)).toBeVisible()
  const video = page.locator('video')
  for (let i = 0; i < 12 && (await video.evaluate((v: HTMLVideoElement) => v.readyState)) <= 2; i++) {
    await page.clock.runFor(12_000)
    await page.waitForTimeout(500)
  }
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThan(2)
})
