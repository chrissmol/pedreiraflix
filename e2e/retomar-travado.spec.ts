import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import ffmpegPath from 'ffmpeg-static'
import { seedSession } from './helpers'

// Continuar assistindo: filme com posicao salva nunca pode ficar no spinner para sempre. O filme real e grande; o seek
// para a posicao salva pede um trecho que o provedor/Worker pode nunca devolver. O mock tem um mp4 minusculo (cabe todo
// no buffer), por isso aqui o arquivo e um mp4 de ~60 MB servido por Range e o pedido do trecho salvo e que trava.
const GRANDE = path.join(os.tmpdir(), 'pf-retomar-grande.mp4')
const PRIMEIRO_TRECHO = 3_000_000

test.beforeAll(() => {
  if (fs.existsSync(GRANDE)) return
  execFileSync(ffmpegPath!, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '20', '-c:v', 'libx264', '-b:v', '24M', '-minrate', '24M', '-maxrate', '24M', '-bufsize', '24M', '-x264-params', 'nal-hrd=cbr', '-pix_fmt', 'yuv420p', '-g', '25', '-c:a', 'aac', '-movflags', '+faststart', GRANDE])
})

test.beforeEach(async ({ page }) => {
  await seedSession(page)
})

async function salvarPosicao(page: Page) {
  await page.goto('/watch/movie/1?ext=mp4&name=Filme%20Explosivo')
  await page.waitForFunction(() => (document.querySelector('video')?.duration ?? 0) > 0, null, { timeout: 15000 })
  await page.evaluate(() => { document.querySelector('video')!.currentTime = 12 })
  await expect.poll(() => page.evaluate(() => localStorage.getItem('iptv-library')?.includes('"positionSeconds":1') ?? false)).toBe(true)
}

async function servirGrande(page: Page, aoSeek: 'pendura' | '403') {
  const arquivo = fs.readFileSync(GRANDE)
  await page.route(/\/api\/stream|\/movie\/demo/, async (route) => {
    const range = route.request().headers().range
    const m = range ? /bytes=(\d+)-(\d*)/.exec(range) : null
    const ini = m ? Number(m[1]) : 0
    if (ini >= PRIMEIRO_TRECHO) return aoSeek === 'pendura' ? undefined : route.fulfill({ status: 403, body: 'forbidden' }) // pendura = nunca responde
    const fim = Math.min(arquivo.length - 1, ini + PRIMEIRO_TRECHO - 1)
    return route.fulfill({
      status: 206,
      headers: { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-range': `bytes ${ini}-${fim}/${arquivo.length}` },
      body: arquivo.subarray(ini, fim + 1),
    })
  })
}

for (const aoSeek of ['pendura', '403'] as const) {
  test(`Continuar assistindo: trecho salvo que ${aoSeek === 'pendura' ? 'nunca chega' : 'volta 403'} mostra erro com Tentar novamente e Voltar`, async ({ page }) => {
    test.setTimeout(90_000)
    await salvarPosicao(page)
    await servirGrande(page, aoSeek)
    await page.goto('/')
    await page.getByText('Quase no fim').click()
    await expect(page).toHaveURL(/\/watch\/movie\/1/)
    const erro = page.getByRole('button', { name: 'Tentar novamente' })
    await expect(erro).toBeVisible({ timeout: 45_000 })
    await expect(page.getByRole('button', { name: 'Voltar' }).last()).toBeVisible()
    await expect(page.locator('.animate-spin')).toHaveCount(0)
  })
}
