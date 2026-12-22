import assert from 'node:assert/strict'
import { test } from 'node:test'

// Cache da Cloudflare de mentira (so o que o Worker usa: match e put).
const store = new Map()
globalThis.caches = { default: { match: async (r) => store.get(r.url)?.clone(), put: async (r, res) => void store.set(r.url, res) } }

test('listas: cache fresco evita o provedor; 403 serve a copia; contas diferentes nao se misturam', async () => {
  const { default: worker } = await import('../../worker/index.js')
  let status = 200
  let chamadas = 0
  globalThis.fetch = async () => {
    chamadas++
    return status === 200 ? Response.json([{ id: 1 }]) : new Response('{"message":"blip"}', { status })
  }
  const pedido = (senha = 'p', cat = '9') =>
    new Request(`http://app/api/xtream?base=http://drextcdn.online&path=player_api.php&action=get_vod_streams&category_id=${cat}`, {
      headers: { 'x-xtream-username': 'u', 'x-xtream-password': senha, 'cf-connecting-ip': String(Math.random()) },
    })
  assert.equal((await worker.fetch(pedido(), {})).status, 200)
  assert.equal(chamadas, 1)
  const r2 = await worker.fetch(pedido(), {})
  assert.equal(r2.headers.get('x-cache'), 'hit')
  assert.equal(chamadas, 1)
  assert.equal((await worker.fetch(pedido('outra'), {})).headers.get('x-cache'), null) // outra conta: pergunta ao provedor
  assert.equal(chamadas, 2)
  // envelhece a copia: provedor recusa -> serve a antiga
  for (const [k, v] of store) store.set(k, new Response(await v.clone().text(), { headers: { 'content-type': 'application/json', 'x-guardado-em': '1' } }))
  status = 403
  const r3 = await worker.fetch(pedido(), {})
  assert.equal(r3.status, 200)
  assert.equal(r3.headers.get('x-cache'), 'stale')
  assert.equal((await worker.fetch(pedido('p', '77'), {})).status, 403) // sem copia: erro de verdade
  for (const k of store.keys()) assert.ok(!k.includes('segredo') && !/[?&]password=/.test(k))
})

test('listas: provedor sem resposta, pagina de bloqueio e auth 0 tambem servem a copia, sem estraga-la', async () => {
  const { default: worker } = await import('../../worker/index.js')
  store.clear()
  const pedido = () =>
    worker.fetch(
      new Request('http://app/api/xtream?base=http://painel.example&path=player_api.php&action=get_series', { headers: { 'x-xtream-username': 'u', 'x-xtream-password': 'p' } }),
      {},
    )
  globalThis.fetch = async () => Response.json([{ id: 7 }])
  await pedido()
  for (const [k, v] of store) store.set(k, new Response(await v.clone().text(), { headers: { 'x-guardado-em': '1' } }))
  for (const ruim of [
    async () => { throw new DOMException('tempo', 'TimeoutError') },
    async () => new Response('<html>bloqueio</html>', { headers: { 'content-type': 'text/html' } }),
    async () => Response.json({ user_info: { auth: 0 } }),
  ]) {
    globalThis.fetch = ruim
    const res = await pedido()
    assert.equal(res.headers.get('x-cache'), 'stale')
    assert.deepEqual(await res.json(), [{ id: 7 }])
  }
})
