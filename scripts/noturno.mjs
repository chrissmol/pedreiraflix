// Teste noturno contra o site PUBLICADO (nao usa o painel falso nem credencial): abre a tela de entrada em iPhone (WebKit),
// PC e TV (Fire TV), e confere que renderiza, o foco cai no campo do codigo (TV: so setas + OK), nao ha erro de JS nem
// resposta HTTP >= 400 do proprio site, e que um codigo errado e recusado pelo Worker. Os e2e completos usam o painel falso
// e rodam no CI a cada push; isto pega o que so quebra no ar. Uso: node scripts/noturno.mjs [url]. Sai com 1 se algo falhar.
import { chromium, webkit, devices } from 'playwright'

const BASE = (process.argv[2] || 'https://pedreiraflix.chrisouzamol.workers.dev').replace(/\/$/, '')
const TV_UA = 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36'
const PERFIS = [
  { nome: 'iPhone (WebKit)', motor: webkit, ctx: devices['iPhone 15'] },
  { nome: 'PC', motor: chromium, ctx: devices['Desktop Chrome'] },
  { nome: 'TV', motor: chromium, ctx: { userAgent: TV_UA, viewport: { width: 960, height: 540 } }, tv: true },
]

async function rodar({ nome, motor, ctx, tv }) {
  const falhas = []
  let browser
  try {
    browser = await motor.launch()
    const page = await (await browser.newContext(ctx)).newPage()
    page.on('pageerror', (e) => falhas.push(`erro de JS: ${e.message}`))
    page.on('console', (m) => m.type() === 'error' && falhas.push(`console: ${m.text()}`))
    page.on('response', (r) => r.status() >= 400 && r.url().startsWith(BASE) && falhas.push(`HTTP ${r.status()} ${r.url()}`))
    await page.goto(BASE, { waitUntil: 'networkidle', timeout: 30_000 })
    const campo = page.getByLabel('Código do grupo')
    await campo.waitFor({ timeout: 10_000 })
    if (!(await campo.evaluate((e) => e === document.activeElement))) falhas.push('foco nao caiu no campo do codigo')
    if (tv && !(await page.evaluate(() => document.documentElement.classList.contains('tv')))) falhas.push('modo TV nao ligou')
    // Rolagem horizontal = tela estourando a largura (celular).
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) falhas.push('tela estoura a largura')
    await campo.fill('codigo-errado-do-teste-noturno')
    await page.keyboard.press('Enter')
    await page.getByText('Código errado').waitFor({ timeout: 10_000 }).catch(() => falhas.push('codigo errado nao foi recusado com "Código errado"'))
  } catch (e) {
    falhas.push(e.message.split('\n')[0])
  } finally {
    await browser?.close()
  }
  // 403 do codigo errado e esperado; o resto do console/HTTP conta.
  return { nome, falhas: falhas.filter((f) => !/\/api\/grupo$/.test(f) && !/status of 403/.test(f)) }
}

// Uma oscilacao nao vira aviso: quem falhou roda de novo depois de 60 s.
let resultados = []
for (const p of PERFIS) resultados.push(await rodar(p))
if (resultados.some((r) => r.falhas.length)) {
  await new Promise((r) => setTimeout(r, Number(process.env.ESPERA ?? 60_000)))
  resultados = await Promise.all(resultados.map((r, i) => (r.falhas.length ? rodar(PERFIS[i]) : r)))
}
for (const r of resultados) console.log(`${r.falhas.length ? 'FALHOU' : 'OK    '} ${r.nome}${r.falhas.map((f) => `\n         - ${f}`).join('')}`)
process.exit(resultados.some((r) => r.falhas.length) ? 1 : 0)
