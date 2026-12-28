// Prova do app do Windows de verdade (src-tauri/): abre o .exe (WebView2) num runner Windows do GitHub, apontado para o
// site desta versao servido localmente com o "Worker" falso devolvendo 403 em /api/. Entra pela tela de login com o
// painel falso (e2e/mock-xtream.mjs, porta 8790) e tem de abrir o catalogo e TOCAR filme, HLS e canal ao vivo pelo
// servidor 127.0.0.1 do app (direto.rs), sem nenhum pedido de video chegar ao Worker.
// Uso (CI: .github/workflows/windows.yml): node scripts/provar-direto-windows.mjs <caminho do .exe>
import { spawn } from 'node:child_process'
import { chromium } from 'playwright'
import { apiHits, iniciarFalsoWorker } from './falso-worker.mjs'

const exe = process.argv[2]
// https como a producao; o CI gera o certificado (autoassinado) e o app aceita por --ignore-certificate-errors.
const SITE = 'https://127.0.0.1:5173'
const MOCK = { baseUrl: 'http://127.0.0.1:8790', username: 'demo', password: 'demo123' }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ehVideo = (h) => h.startsWith('/api/stream?') && /\/(movie|series|live|hls|timeshift)\/|\.(m3u8|ts|mp4|vtt)\b/.test(h)
const falhas = []
const ok = (cond, msg) => {
  console.log(`${cond ? 'ok   ' : 'FALHOU'} — ${msg}`)
  if (!cond) falhas.push(msg)
}
const mock = (path) => fetch(`http://127.0.0.1:8790${path}`)

// Mesma Content-Security-Policy da producao (a que ja esta no ar com o 127.0.0.1:*), para provar que ela deixa o video passar.
const csp = (await fetch('https://pedreiraflix.chrisouzamol.workers.dev/')).headers.get('content-security-policy')
ok(!!csp && csp.includes('http://127.0.0.1:*'), 'CSP de producao libera 127.0.0.1')
iniciarFalsoWorker('127.0.0.1', { tls: { key: process.env.TLS_KEY, cert: process.env.TLS_CERT }, csp })
// Mesmas flags do tauri.conf.json (LNA/PNA) mais a porta de depuracao para o teste dirigir a janela.
// ip-address-space-overrides: faz o site de teste contar como "publico" (como o do Cloudflare), para valer a regra de rede local do Chromium.
const flags = '--remote-debugging-port=9222 --ignore-certificate-errors --ip-address-space-overrides=127.0.0.1:5173=public --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,BlockInsecurePrivateNetworkRequests'
const app = spawn(exe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: flags }, stdio: 'inherit' })
app.on('error', (e) => console.log('erro ao abrir o app:', e.message))
app.on('exit', (c) => console.log('app saiu com codigo', c))

let browser
for (let i = 0; i < 60 && !browser; i++) {
  try {
    browser = await chromium.connectOverCDP('http://127.0.0.1:9222')
  } catch {
    await sleep(2000)
  }
}
if (!browser) {
  console.log('FALHOU — nao conectou ao WebView2 do app')
  const { execSync } = await import('node:child_process')
  for (const c of ['netstat -ano | findstr LISTENING | findstr "9222 5173"', 'tasklist | findstr /i "pedreiraflix msedgewebview2"']) {
    try {
      console.log(`> ${c}\n${execSync(c, { shell: 'cmd.exe' }).toString()}`)
    } catch (e) {
      console.log(`> ${c}\n(sem saida)`)
    }
  }
  process.exit(1)
}
let page
for (let i = 0; i < 60 && !page; i++) {
  page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith(SITE))
  if (!page) await sleep(1000)
}
if (!page) {
  console.log('FALHOU — a janela do app nao abriu o site', browser.contexts().flatMap((c) => c.pages()).map((p) => p.url()))
  process.exit(1)
}
page.on('pageerror', (e) => console.log('pageerror:', e.message))
page.on('console', (m) => ['error', 'warning'].includes(m.type()) && console.log(`console.${m.type()}:`, m.text().slice(0, 300)))

await page.evaluate(() => localStorage.clear())
await page.goto(`${SITE}/login`)
ok(await page.evaluate(() => '__TAURI_INTERNALS__' in window), 'a pagina esta dentro do app (comandos nativos disponiveis)')
await page.getByLabel(/Endereço do servidor/).fill(MOCK.baseUrl)
await page.getByLabel('Usuário', { exact: true }).fill(MOCK.username)
await page.getByLabel('Senha', { exact: true }).fill(MOCK.password)
await page.getByRole('button', { name: 'Entrar', exact: true }).click()
try {
  await page.getByText('Filme Explosivo').first().waitFor({ timeout: 60_000 })
  ok(true, 'login pela tela e catalogo abrem direto no painel (Worker em 403)')
} catch {
  ok(false, `login nao entrou: ${(await page.evaluate(() => document.body.innerText)).slice(0, 300)}`)
}

const tocar = async (nome, rota, esperaSrc) => {
  await page.goto(`${SITE}${rota}`)
  try {
    await page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) > 2, null, { timeout: 60_000 })
    const src = await page.evaluate(() => document.querySelector('video')?.currentSrc || '')
    ok(esperaSrc ? src.includes('127.0.0.1') && src.includes('/s?t=') : true, `${nome}: tocou (src ${src.slice(0, 70)}...)`)
  } catch (e) {
    ok(false, `${nome}: nao tocou — ${String(e.message).split('\n')[0]}`)
    console.log(JSON.stringify(await page.evaluate(() => {
      const v = document.querySelector('video')
      return { url: location.href, src: v?.currentSrc || v?.src || null, readyState: v?.readyState, erro: v?.error ? `${v.error.code} ${v.error.message}` : null, t: v?.currentTime, texto: document.body.innerText.slice(0, 200) }
    })))
  }
}
await tocar('filme mp4', '/watch/movie/1?ext=mp4&name=Filme%20Explosivo', true)
await tocar('filme HLS com audio', '/watch/movie/3?ext=m3u8&name=Multi', false)
await mock('/__mock/live-redirect?on=1')
await tocar('canal ao vivo (redirecionado)', '/watch/live/101?name=Canal', false)
await sleep(8000)
const sessoes = await (await mock('/__mock/live-sessions')).json()
ok(sessoes.length <= 2, `ao vivo: ${sessoes.length} sessao(oes) aberta(s) no provedor (esperado 1-2)`)
ok(!apiHits.some(ehVideo), `nenhum pedido de video chegou ao Worker (${apiHits.filter(ehVideo).length})`)
const pedidos = await (await mock('/__requests')).json()
ok(pedidos.some((p) => p.includes('/movie/demo/demo123/1.mp4')), 'o painel recebeu o pedido do filme direto do PC')
if (falhas.length) console.log('--- pedidos ao Worker ---\n' + (apiHits.filter((h) => h.startsWith('/api/stream?')).join('\n') || apiHits.slice(0, 8).join('\n')))
console.log(falhas.length ? `\n${falhas.length} falha(s)` : '\nTudo certo')
app.kill()
process.exit(falhas.length ? 1 : 0)
