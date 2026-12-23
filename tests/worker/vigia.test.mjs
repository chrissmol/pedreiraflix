import assert from 'node:assert/strict'
import { test } from 'node:test'
import worker from '../../worker/index.js'

test('cron: chama a vigia no GitHub com o token; sem token nao chama; recusa do GitHub vira erro no log', async () => {
  const calls = []
  let status = 204
  globalThis.fetch = async (url, init) => {
    calls.push([url, init])
    return new Response(null, { status })
  }
  await worker.scheduled({}, {})
  assert.equal(calls.length, 0)
  await worker.scheduled({}, { VIGIA_TOKEN: 'abc' })
  assert.match(calls[0][0], /\/actions\/workflows\/vigia\.yml\/dispatches$/)
  assert.equal(calls[0][1].headers.authorization, 'Bearer abc')
  assert.deepEqual(JSON.parse(calls[0][1].body), { ref: 'main' })
  status = 401
  await assert.rejects(worker.scheduled({}, { VIGIA_TOKEN: 'abc' }), /401/)
})
