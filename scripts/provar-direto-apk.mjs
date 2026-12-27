// Prova do video direto no APK (android/.../Direto.java): num emulador, o "Worker" falso devolve 403 a tudo em /api/
// e o painel falso (e2e/mock-xtream.mjs, porta 8790) responde so ao aparelho. O app tem de entrar, abrir o catalogo
// e TOCAR filme, filme em HLS (lista mestra + audio) e canal ao vivo (com redirecionamento), sem nenhum pedido
// /api/stream chegar ao Worker. Uso (CI: .github/workflows/direto-apk.yml): node scripts/provar-direto-apk.mjs
// Pre-requisitos: APK de teste (debug, aponta para http://localhost:5173) instalado, painel falso no ar, dist/ gerado.
import { execFileSync } from 'node:child_process'
import { createReadStream, existsSync, statSync } from 'node:fs'
import http from 'node:http'
import { extname, join } from 'node:path'
import { _android } from 'playwright'

const ROOT = new URL('..', import.meta.url).pathname
const PKG = 'com.pedreiraflix.app.teste'
const MOCK = { baseUrl: 'http://10.0.2.2:8790', username: 'demo', password: 'demo123' }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const adb = (...a) => execFileSync('adb', a, { encoding: 'utf8', timeout: 120_000 }).trim()

// "Worker" falso: o site (dist/) e 403 em toda a API, como a producao ve o provedor.
const apiHits = []
const tipos = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.woff2': 'font/woff2' }
http
  .createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    if (u.pathname.startsWith('/api/')) {
      apiHits.push(`${u.pathname}${u.pathname === '/api/stream' ? '?url=' + (u.searchParams.get('url') || u.searchParams.get('p') || '') : ''}`)
      res.writeHead(403, { 'content-type': 'text/html', 'x-diag': 'direto=403;relay=403' })
      return res.end('<html><head><title>403 Forbidden</title></head></html>')
    }
    let f = join(ROOT, 'dist', u.pathname === '/' ? 'index.html' : u.pathname)
    if (!existsSync(f) || statSync(f).isDirectory()) f = join(ROOT, 'dist/index.html')
    res.writeHead(200, { 'content-type': tipos[extname(f)] || 'application/octet-stream' })
    createReadStream(f).pipe(res)
  })
  .listen(5173, '0.0.0.0')

// So video conta: poster e logo ainda passam pelo Worker (proxyImage), e o painel falso os serve em localhost.
const ehVideo = (h) => h.startsWith('/api/stream?') && /\/(movie|series|live|hls|timeshift)\/|\.(m3u8|ts|mp4|vtt)\b/.test(h)
const falhas = []
const ok = (cond, msg) => {
  console.log(`${cond ? 'ok   ' : 'FALHOU'} — ${msg}`)
  if (!cond) falhas.push(msg)
}

// localhost (nao 10.0.2.2) para a pagina ser contexto seguro: sem isso crypto.randomUUID some e o app cai na tela de erro.
adb('reverse', 'tcp:5173', 'tcp:5173')
adb('shell', 'am', 'force-stop', PKG)
adb('shell', 'am', 'start', '-W', '-n', `${PKG}/com.pedreiraflix.app.MainActivity`)
await sleep(5000)
const [device] = await _android.devices()
const page = await (await device.webView({ pkg: PKG })).page()
page.on('pageerror', (e) => console.log('pageerror:', e.message))
page.on('console', (m) => ['error', 'warning'].includes(m.type()) && console.log(`console.${m.type()}:`, m.text().slice(0, 300)))

await page.goto('http://localhost:5173/login')
await page.evaluate((creds) => {
  const user = { username: creds.username, status: 'Active', expDate: null, isTrial: false, activeConnections: '0', maxConnections: '2' }
  const server = { url: 'localhost', serverName: 'Mock Panel', timezone: 'America/Sao_Paulo' }
  localStorage.setItem('iptv-session', JSON.stringify({ state: { credentials: creds, user, server, sessionWarning: null }, version: 0 }))
}, MOCK)

// Catalogo direto (so o HTTP nativo alcanca o painel: o Worker falso responde 403).
await page.goto('http://localhost:5173/movies')
await page.getByText('Filme Explosivo').first().waitFor({ timeout: 60_000 })
ok(true, 'catalogo abre direto no painel (Worker em 403)')

const tocar = async (nome, rota, esperaSrc) => {
  await page.goto(`http://localhost:5173${rota}`)
  try {
    await page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) > 2, null, { timeout: 60_000 })
    const src = await page.evaluate(() => document.querySelector('video')?.currentSrc || '')
    // HLS pelo hls.js toca por blob:; o progressivo mostra a URL. Em qualquer caso nao pode ter tocado pelo Worker.
    ok(esperaSrc ? src.includes('/api/stream?url=') : true, `${nome}: tocou (src ${src.slice(0, 60)}...)`)
  } catch (e) {
    ok(false, `${nome}: nao tocou — ${String(e.message).split('\n')[0]}`)
    console.log(
      JSON.stringify(
        await page.evaluate(() => {
          const v = document.querySelector('video')
          return { url: location.href, src: v?.currentSrc || v?.src || null, readyState: v?.readyState, erro: v?.error ? `${v.error.code} ${v.error.message}` : null, t: v?.currentTime, texto: document.body.innerText.slice(0, 200) }
        }),
      ),
    )
  }
}
await tocar('filme mp4', '/watch/movie/1?ext=mp4&name=Filme%20Explosivo', true)
await tocar('filme HLS com audio', '/watch/movie/3?ext=m3u8&name=Multi', false)
await fetchMock('/__mock/live-redirect?on=1')
await tocar('canal ao vivo (redirecionado)', '/watch/live/101?name=Canal', false)
await sleep(8000) // varias recargas da lista ao vivo
const sessoes = await (await fetchMock('/__mock/live-sessions')).json()
ok(sessoes.length <= 2, `ao vivo: ${sessoes.length} sessao(oes) aberta(s) no provedor depois de varias recargas (esperado 1-2)`)
ok(!apiHits.some(ehVideo), `nenhum pedido de video chegou ao Worker (${apiHits.filter(ehVideo).length})`)
const pedidos = await (await fetchMock('/__requests')).json()
ok(pedidos.some((p) => p.includes('/movie/demo/demo123/1.mp4')), 'o painel recebeu o pedido do filme direto do aparelho')

if (falhas.length) {
  const log = adb('logcat', '-d', '-t', '4000')
  console.log('--- pedidos que chegaram ao Worker ---')
  console.log(apiHits.filter((h) => h.startsWith('/api/stream?')).join('\n') || apiHits.slice(0, 8).join('\n'))
  console.log('--- logcat (erros e Direto) ---')
  console.log(log.split('\n').filter((l) => /FATAL|AndroidRuntime|Direto|DiretoWebView|Capacitor.*(Error|Exception)|Process: com\.pedreiraflix|SIG|DEBUG/.test(l)).slice(-60).join('\n'))
}
console.log(falhas.length ? `\n${falhas.length} falha(s)` : '\nTudo certo')
process.exit(falhas.length ? 1 : 0)

function fetchMock(path) {
  return fetch(`http://127.0.0.1:8790${path}`)
}
