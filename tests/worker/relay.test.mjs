import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../../relay/relay.js'

const ask = (u, init) => globalThis.__relayHandler(new Request(`http://relay/?u=${encodeURIComponent(u)}`, init))

test('relay: recusa metodo, host fora da lista e https', async () => {
  assert.equal((await ask('http://drextcdn.online/x', { method: 'POST' })).status, 405)
  globalThis.fetch = async () => new Response('ok')
  assert.equal((await ask('http://trastcdn.online/x')).status, 200)
  assert.equal((await ask('http://evil.example/x')).status, 403)
  assert.equal((await ask('http://drextcdn.online.evil.example/x')).status, 403)
  assert.equal((await ask('https://drextcdn.online/x')).status, 403)
})

test('relay: repete o pedido com user agent e range e devolve status e cabecalhos', async () => {
  let seen
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), init }
    return new Response('abc', { status: 206, headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-2/9', 'set-cookie': 'x=1' } })
  }
  const res = await ask('http://drexadn.online/live/u/p/1.ts', { headers: { range: 'bytes=0-2', 'user-agent': 'Mozilla/5.0' } })
  assert.equal(seen.url, 'http://drexadn.online/live/u/p/1.ts')
  assert.equal(seen.init.headers.range, 'bytes=0-2')
  assert.equal(seen.init.redirect, 'manual')
  assert.equal(res.status, 206)
  assert.equal(res.headers.get('content-range'), 'bytes 0-2/9')
  assert.equal(res.headers.get('set-cookie'), null)
})

test('worker: com RELAY_URL, 403 direto cai no relay; 200 direto nao usa o relay', async () => {
  const { default: worker } = await import('../../worker/index.js')
  let direto = 403
  const calls = []
  const uas = []
  globalThis.fetch = async (url, init) => {
    calls.push(String(url))
    uas.push(new Headers(init?.headers).get('user-agent'))
    return String(url).startsWith('http://drextcdn') && direto === 403 ? new Response('403', { status: 403 }) : Response.json({ user_info: { auth: 1 } })
  }
  const pedido = () =>
    new Request('http://app/api/xtream?base=http://drextcdn.online&path=player_api.php', {
      headers: { 'x-xtream-username': 'u', 'x-xtream-password': 'p', 'cf-connecting-ip': String(Math.random()) },
    })
  const env = { RELAY_URL: 'https://r.exemplo.vercel.app/api/relay/' }
  const r1 = await worker.fetch(pedido(), env)
  assert.equal(r1.status, 200)
  assert.equal(r1.headers.get('x-via'), 'relay')
  assert.equal(r1.headers.get('x-diag'), 'direto=403;relay=200;tentativas=1')
  assert.equal(uas[0], 'Mozilla/5.0') // direto: como sempre
  assert.match(uas[1], /Chrome\//) // pelo relay: user agent de navegador
  assert.match(calls[0], /^http:\/\/drextcdn\.online\/player_api\.php/)
  assert.match(calls[1], /^https:\/\/r\.exemplo\.vercel\.app\/api\/relay\?u=http%3A%2F%2Fdrextcdn\.online%2Fplayer_api\.php/)
  calls.length = 0
  direto = 200
  assert.equal((await worker.fetch(pedido(), env)).status, 200)
  assert.equal(calls.length, 1)
  calls.length = 0
  assert.equal((await worker.fetch(pedido(), {})).status, 200) // sem RELAY_URL: so direto
  assert.equal(calls.length, 1)
})

test('vercel: api/relay.js adapta req/res ao handler do relay', async () => {
  const { default: vercel } = await import('../../api/relay.js')
  globalThis.fetch = async () => new Response('{"user_info":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
  const sent = []
  const res = Object.assign(new (await import('node:stream')).PassThrough(), { setHeader: (k, v) => sent.push([k, v]) })
  const chunks = []
  res.on('data', (c) => chunks.push(c))
  await vercel({ url: `/api/relay?u=${encodeURIComponent('http://drexadn.online/player_api.php')}`, method: 'GET', headers: { host: 'x.vercel.app' } }, res)
  await new Promise((r) => res.on('end', r))
  assert.equal(res.statusCode, 200)
  assert.equal(Buffer.concat(chunks).toString(), '{"user_info":{}}')
})

test('worker: /api/relay-check mostra direto e via relay sem credenciais', async () => {
  const { default: worker } = await import('../../worker/index.js')
  globalThis.fetch = async (url) => new Response(String(url).startsWith('https://r.') ? 'ok' : 'nao', { status: String(url).startsWith('https://r.') ? 401 : 403 })
  const res = await worker.fetch(new Request('http://app/api/relay-check?base=http://trastcdn.online', { headers: { 'cf-connecting-ip': String(Math.random()) } }), { RELAY_URL: 'https://r.exemplo.vercel.app/api/relay' })
  const j = await res.json()
  assert.equal(j.relay, 'r.exemplo.vercel.app')
  assert.equal(j.direto.status, 403)
  assert.equal(j.viaRelay.status, 401)
})

test('worker: 403 pelo relay repete (IP da Vercel muda) e devolve o 200; so desiste na 3a', async () => {
  const { default: worker } = await import('../../worker/index.js')
  let relay403 = 2
  let relayCalls = 0
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('http://')) return new Response('403', { status: 403 })
    relayCalls++
    return relayCalls <= relay403 ? new Response('403 Forbidden', { status: 403 }) : Response.json({ user_info: { auth: 1 } })
  }
  const pedido = () =>
    new Request('http://app/api/xtream?base=http://drextcdn.online&path=player_api.php', {
      headers: { 'x-xtream-username': `u${Math.random()}`, 'x-xtream-password': 'p', 'cf-connecting-ip': String(Math.random()) },
    })
  const env = { RELAY_URL: 'https://r.exemplo.vercel.app/api/relay' }
  const ok = await worker.fetch(pedido(), env)
  assert.equal(ok.status, 200)
  assert.equal(relayCalls, 3)
  assert.match(ok.headers.get('x-diag'), /relay=200;tentativas=3/)
  relayCalls = 0
  relay403 = 99
  const ruim = await worker.fetch(pedido(), env)
  assert.equal(ruim.status, 403)
  assert.equal(relayCalls, 3)
  assert.match(ruim.headers.get('x-diag'), /tentativas=3;corpo=403 Forbidden/)
})

test('worker: lista de dominios do relay e a mesma do relay.js', async () => {
  const { readFile } = await import('node:fs/promises')
  const re = /HOSTS = (\/.+\/i)/
  const [w, r] = await Promise.all(['worker/index.js', 'relay/relay.js'].map((f) => readFile(new URL(`../../${f}`, import.meta.url), 'utf8')))
  assert.equal(w.match(re)[1], r.match(re)[1])
})

test('worker: 403 de host que o relay nao atende (capa) nao usa o relay nem derruba as outras capas', async () => {
  const { default: worker } = await import('../../worker/index.js')
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    return String(url).endsWith('ruim.png') ? new Response('nao', { status: 403 }) : new Response('img', { headers: { 'content-type': 'image/png' } })
  }
  const capa = (n) => worker.fetch(new Request(`http://app/api/stream?url=${encodeURIComponent(`https://i.ibb.co/${n}.png`)}`), { RELAY_URL: 'https://r.exemplo.vercel.app/api/relay' })
  assert.equal((await capa('ruim')).status, 403)
  assert.equal((await capa('boa')).status, 200)
  assert.deepEqual(calls, ['https://i.ibb.co/ruim.png', 'https://i.ibb.co/boa.png'])
})

test('worker: lista de canal que veio pelo relay aponta para o provedor, nao para o relay', async () => {
  const { default: worker } = await import('../../worker/index.js')
  globalThis.fetch = async (url) => {
    const res = String(url).startsWith('https://r.')
      ? new Response('#EXTM3U\n#EXTINF:2,\n/hls/tok/1.ts\n', { headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
      : new Response('403', { status: 403 })
    Object.defineProperty(res, 'url', { value: String(url) }) // como o fetch de verdade
    return res
  }
  const res = await worker.fetch(new Request(`http://app/api/stream?url=${encodeURIComponent('http://drextcdn.online/live/u/p/1.m3u8')}`), { RELAY_URL: 'https://r.exemplo.vercel.app/api/relay' })
  assert.match(await res.text(), new RegExp(encodeURIComponent('http://drextcdn.online/hls/tok/1.ts').replace(/[.]/g, '\\.')))
})

test('relay: o prazo de 20 s vale so ate a resposta comecar, nao corta o video', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let signal
  globalThis.fetch = async (_url, init) => {
    signal = init.signal
    return new Response('video')
  }
  assert.equal((await ask('http://drexadn.online/movie/u/p/1.mp4')).status, 200)
  t.mock.timers.tick(60_000)
  assert.equal(signal.aborted, false)
  globalThis.fetch = (_url, init) => new Promise((_, no) => init.signal.addEventListener('abort', () => no(init.signal.reason)))
  const preso = ask('http://drexadn.online/movie/u/p/1.mp4')
  t.mock.timers.tick(20_000)
  assert.equal((await preso).status, 502)
})

test('worker: recusa geral (direto + relay 403) pausa a conta por 20 s e nao toca mais no provedor', async () => {
  const { default: worker } = await import('../../worker/index.js')
  const calls = []
  globalThis.fetch = async (url) => (calls.push(String(url)), new Response('403', { status: 403 }))
  const pedido = (action) =>
    new Request(`http://app/api/xtream?base=http://quarvixel.online&path=player_api.php&action=${action}`, {
      headers: { 'x-xtream-username': 'pausa', 'x-xtream-password': 'p', 'cf-connecting-ip': String(Math.random()) },
    })
  const env = { RELAY_URL: 'https://r.exemplo.vercel.app/api/relay' }
  const r1 = await worker.fetch(pedido('get_vod_categories'), env)
  assert.equal(r1.status, 403)
  assert.match(r1.headers.get('x-diag'), /tentativas=3/)
  assert.equal(calls.length, 4) // 1 direto + 3 relay
  calls.length = 0
  const r2 = await worker.fetch(pedido('get_series_categories'), env)
  assert.equal(r2.status, 403)
  assert.match(r2.headers.get('x-diag'), /pausa=20s/)
  assert.equal(calls.length, 0)
})

test('worker: o teste de diagnostico (?ua=) ignora a pausa da conta e fala com o provedor', async () => {
  const { default: worker } = await import('../../worker/index.js')
  const calls = []
  globalThis.fetch = async (url) => (calls.push(String(url)), new Response('403', { status: 403 }))
  const pedido = (extra = '') =>
    new Request(`http://app/api/xtream?base=http://trastcdn.online&path=player_api.php${extra}`, {
      headers: { 'x-xtream-username': 'diag', 'x-xtream-password': 'p', 'cf-connecting-ip': String(Math.random()) },
    })
  const env = { RELAY_URL: 'https://r.exemplo.vercel.app/api/relay' }
  await worker.fetch(pedido(), env) // tudo 403: abre a pausa
  calls.length = 0
  assert.match((await worker.fetch(pedido(), env)).headers.get('x-diag'), /pausa=20s/)
  assert.equal(calls.length, 0)
  const d = await worker.fetch(pedido('&ua=vlc'), env)
  assert.doesNotMatch(d.headers.get('x-diag') || '', /pausa/)
  assert.ok(calls.length > 0)
})
