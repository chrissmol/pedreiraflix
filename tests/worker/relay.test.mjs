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

test('worker: 403 pelo relay repete (IP da Vercel muda) e devolve o 200; so desiste na 8a', async () => {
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
      headers: { 'x-xtream-username': 'u', 'x-xtream-password': 'p', 'cf-connecting-ip': String(Math.random()) },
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
  assert.equal(relayCalls, 8)
  assert.match(ruim.headers.get('x-diag'), /tentativas=8;corpo=403 Forbidden/)
})
