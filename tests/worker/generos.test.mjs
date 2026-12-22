import assert from 'node:assert/strict'
import { test } from 'node:test'
import worker from '../../worker/index.js'

const ask = (q, env) => worker.fetch(new Request(`http://app/api/generos?${q}`, { headers: { 'cf-connecting-ip': String(Math.random()) } }), env)

test('generos: junta as paginas do discover do TMDB num so lista de ids', async () => {
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    const page = Number(new URL(String(url)).searchParams.get('page'))
    return Response.json({ results: [{ id: page * 10 }, { id: page * 10 + 1 }] })
  }
  const body = await (await ask('genre=28', { TMDB_TOKEN: 'a.b.c' })).json()
  assert.equal(body.ids.length, 16)
  assert.ok(calls.every((u) => u.includes('/discover/movie') && u.includes('with_genres=28')))
})

test('generos: genero invalido, sem token ou erro do TMDB respondem 204', async () => {
  assert.equal((await ask('genre=abc', { TMDB_TOKEN: 'a.b.c' })).status, 204)
  assert.equal((await ask('genre=28', {})).status, 204)
  globalThis.fetch = async () => new Response('x', { status: 401 })
  assert.equal((await ask('genre=27', { TMDB_TOKEN: 'a.b.c' })).status, 204)
})

test('streaming: discover com a plataforma e regiao BR; invalido ou sem token responde 204', async () => {
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    return Response.json({ results: [{ id: 7 }] })
  }
  const ask2 = (q, env) => worker.fetch(new Request(`http://app/api/streaming?${q}`, { headers: { 'cf-connecting-ip': String(Math.random()) } }), env)
  const body = await (await ask2('provider=8&kind=tv', { TMDB_TOKEN: 'a.b.c' })).json()
  assert.equal(body.ids.length, 10)
  assert.ok(calls.every((u) => u.includes('/discover/tv') && u.includes('with_watch_providers=8') && u.includes('watch_region=BR')))
  assert.equal((await ask2('provider=x', { TMDB_TOKEN: 'a.b.c' })).status, 204)
  assert.equal((await ask2('provider=8', {})).status, 204)
})

test('generos e streaming: pagina recusada pelo TMDB nao deixa a lista incompleta guardada', async () => {
  const puts = []
  const env = { TMDB_TOKEN: 'a.b.c', NOTAS: { get: async () => null, put: async (k) => void puts.push(k) } }
  let cheio = false
  globalThis.fetch = async (url) => (cheio && new URL(String(url)).searchParams.get('page') === '3' ? new Response('', { status: 429 }) : Response.json({ results: [{ id: 1 }] }))
  const pede = (p) => worker.fetch(new Request(`http://app${p}`, { headers: { 'cf-connecting-ip': String(Math.random()) } }), env)
  for (const p of ['/api/generos?genre=28', '/api/streaming?provider=8']) {
    puts.length = 0
    cheio = true
    const parcial = await pede(p)
    assert.equal((await parcial.json()).ids.length > 0, true)
    assert.equal(parcial.headers.get('cache-control'), 'no-store')
    assert.equal(puts.length, 0)
    cheio = false
    await pede(p)
    assert.equal(puts.length, 1)
  }
})
