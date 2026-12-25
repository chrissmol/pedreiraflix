import assert from 'node:assert/strict'
import { test } from 'node:test'
import worker from '../../worker/index.js'

const TARGET = 'https://provedor.example.com/live/seg.ts'
const ask = (extra = {}) =>
  worker.fetch(new Request(`http://app/api/stream?url=${encodeURIComponent(TARGET)}`, extra), {})

function stubFetch(responses) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), range: init?.headers?.range })
    const next = responses[Math.min(calls.length - 1, responses.length - 1)]
    if (next instanceof Error) throw next
    return next()
  }
  return calls
}

test('uma falha passageira do provedor e retentada, nao repassada para a TV', async () => {
  const calls = stubFetch([
    () => new Response('ops', { status: 502 }),
    () => new Response('ops', { status: 504 }),
    () => new Response('video', { status: 200, headers: { 'content-type': 'video/mp2t' } }),
  ])
  const res = await ask()
  assert.equal(res.status, 200)
  assert.equal(calls.length, 3, 'deve ter tentado tres vezes')
})

test('erro que nao adianta repetir passa direto, sem gastar tentativas', async () => {
  const calls = stubFetch([() => new Response('nao existe', { status: 404 })])
  const res = await ask()
  assert.equal(res.status, 404)
  assert.equal(calls.length, 1)
})

test('o cabecalho Range e preservado em todas as tentativas', async () => {
  const calls = stubFetch([
    () => new Response('ops', { status: 503 }),
    () => new Response('parcial', { status: 206, headers: { 'content-range': 'bytes 0-99/1000' } }),
  ])
  const res = await ask({ headers: { range: 'bytes=0-99' } })
  assert.equal(res.status, 206)
  assert.equal(res.headers.get('content-range'), 'bytes 0-99/1000')
  assert.ok(calls.every((c) => c.range === 'bytes=0-99'), 'Range precisa ir em toda tentativa')
})

test('se o provedor falha em todas, o erro chega como 502', async () => {
  stubFetch([() => new Response('ops', { status: 502 })])
  const res = await ask()
  assert.equal(res.status, 502)
})

// Teste na conta real (09/10): o canal redirecionava para http://203.0.113.7/... e o Worker recebia 403
// "error code: 1003" da Cloudflare (Worker nao acessa IP puro).
test('redirecionamento para IP puro e seguido pelo nome <ip>.nip.io', async () => {
  const calls = stubFetch([
    () => new Response(null, { status: 302, headers: { location: 'http://203.0.113.7/hls/canal.m3u8?t=1' } }),
    () => new Response('#EXTM3U\nseg1.ts\n', { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }),
  ])
  const res = await ask()
  assert.equal(res.status, 200)
  assert.equal(calls[1].url, 'http://203.0.113.7.nip.io/hls/canal.m3u8?t=1')
})

test('redirecionamento para endereco interno e barrado', async () => {
  const calls = stubFetch([() => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } })])
  const res = await ask()
  assert.equal(res.status, 403)
  assert.equal(calls.length, 1)
})

// 403 do provedor passa com o corpo dele (o app mostra esse texto no cartao); "host not allowed" so sai do nosso Worker.
test('403 do provedor chega ao app com o corpo original, sem retentar', async () => {
  const calls = stubFetch([() => new Response('Forbidden by panel', { status: 403 })])
  const res = await ask()
  assert.equal(res.status, 403)
  assert.equal(await res.text(), 'Forbidden by panel')
  assert.equal(calls.length, 1)
})

// Lista ao vivo que o provedor redireciona para URL com token novo: o navegador tem que receber o redirecionamento
// (e recarregar a URL final), senao cada recarga da lista de 2 s abre uma sessao nova no provedor.
test('lista m3u8 redirecionada pelo provedor volta como redirecionamento ao navegador', async () => {
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: 'https://provedor.example.com/hls/tok123/c.m3u8' } })
    const r = new Response('#EXTM3U\nseg1.ts\n', { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
    Object.defineProperty(r, 'url', { value: 'https://provedor.example.com/hls/tok123/c.m3u8' })
    return r
  }
  const res = await worker.fetch(new Request(`http://app/api/stream?url=${encodeURIComponent('https://provedor.example.com/live/u/p/1.m3u8')}`), {})
  assert.equal(res.status, 302)
  assert.equal(res.headers.get('location'), `/api/stream?url=${encodeURIComponent('https://provedor.example.com/hls/tok123/c.m3u8')}`)
})

test('530 do provedor e retentado e, se persistir, chega marcado com x-upstream-status', async () => {
  const calls = stubFetch([() => new Response('error code: 1016', { status: 530 })])
  const res = await ask()
  assert.equal(res.status, 530)
  assert.equal(res.headers.get('x-upstream-status'), '530')
  assert.equal(calls.length, 3)
})

test('provedor mudo (sem responder) e cortado e retentado; se persistir, 504 marcado como timeout', async () => {
  const calls = []
  globalThis.fetch = (url, init) => {
    calls.push(String(url))
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('abort'), { name: 'AbortError' }))))
  }
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms >= 8000 ? 5 : ms, ...a)
  try {
    const res = await ask()
    assert.equal(res.status, 504)
    assert.equal(res.headers.get('x-upstream-status'), 'timeout')
    assert.equal(calls.length, 3)
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
})

test('206 que ignora o fim do Range e cortado no trecho pedido', async () => {
  stubFetch([() => new Response('0123456789', { status: 206, headers: { 'content-range': 'bytes 0-9/10', 'content-length': '10' } })])
  const res = await ask({ headers: { range: 'bytes=0-1' } })
  assert.equal(res.status, 206)
  assert.equal(res.headers.get('content-range'), 'bytes 0-1/10')
  assert.equal(res.headers.get('content-length'), '2')
  assert.equal(await res.text(), '01')
})

test('Range em aberto e 206 correto passam intactos', async () => {
  stubFetch([() => new Response('0123456789', { status: 206, headers: { 'content-range': 'bytes 0-9/10' } })])
  const res = await ask({ headers: { range: 'bytes=0-' } })
  assert.equal(res.headers.get('content-range'), 'bytes 0-9/10')
  assert.equal(await res.text(), '0123456789')
})
