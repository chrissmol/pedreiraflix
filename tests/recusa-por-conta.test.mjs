import assert from 'node:assert/strict'
import { test } from 'node:test'
import { XtreamClient } from '../src/lib/xtream.ts'

test('403 de uma conta nao vale para outra conta do mesmo servidor', async () => {
  globalThis.fetch = async (_url, init) => (init.headers['x-xtream-username'] === 'a' ? new Response('nao', { status: 403 }) : Response.json([]))
  const conta = (username) => new XtreamClient({ baseUrl: 'http://painel.example', username, password: 'p' })
  await assert.rejects(conta('a').getSeries('1'), /403/)
  assert.deepEqual(await conta('b').getSeries('1'), [])
})
