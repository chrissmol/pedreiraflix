import test from 'node:test'
import assert from 'node:assert/strict'
import { XtreamClient } from '../src/lib/xtream.ts'
import { marcarLocalProxy } from '../src/lib/localProxy.ts'

const c = new XtreamClient({ baseUrl: 'http://prov.example', username: 'u', password: 'p' })

test('sem proxy do aparelho o video segue pelo Worker', () => {
  marcarLocalProxy(false)
  assert.match(c.streamUrl('movie', 7, 'mp4'), /^\/api\/stream\?/)
})

test('com proxy do aparelho o video sai por 127.0.0.1 com o endereco direto do provedor', () => {
  marcarLocalProxy(true)
  const u = new URL(c.streamUrl('live', 9, 'm3u8'))
  assert.equal(u.origin, 'http://127.0.0.1:38517')
  assert.equal(u.searchParams.get('url'), 'http://prov.example/live/u/p/9.m3u8')
  assert.match(c.downloadUrl('movie', 7, 'mp4', 'Filme'), /^http:\/\/127\.0\.0\.1:38517\/s\?url=.*&download=1&filename=Filme\.mp4$/)
  marcarLocalProxy(false)
})
