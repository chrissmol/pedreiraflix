import assert from 'node:assert/strict'
import { test } from 'node:test'
import { liveLogo, posterSize, proxyImage } from '../src/lib/xtream.ts'

// Etiquetas de qualidade do ibb.co viravam dezenas de pedidos 520 no proxy (que tambem leva o video).
test('etiqueta de qualidade nao vira logo de canal', () => {
  for (const f of ['SD', 'HD', 'FHD', 'H265']) assert.equal(liveLogo(`https://i.ibb.co/jTZZKbK/${f}.png`), null)
})

test('logo normal continua pelo proxy', () => {
  assert.equal(liveLogo('https://i.ibb.co/abc/espn.png'), '/api/stream?url=https%3A%2F%2Fi.ibb.co%2Fabc%2Fespn.png')
  assert.equal(liveLogo(null), null)
})

test('capa do TMDB vai para o cartao no tamanho menor; o resto fica como veio', () => {
  const capa = (t) => proxyImage(`https://image.tmdb.org/t/p/${t}/abc.jpg`)
  for (const t of ['original', 'w600_and_h900_bestv2', 'w780', 'w500']) assert.equal(posterSize(capa(t), 'w342'), capa('w342'))
  assert.equal(posterSize(capa('w185'), 'w342'), capa('w185'))
  const outra = proxyImage('http://provedor.example/original/capa.jpg')
  assert.equal(posterSize(outra, 'w342'), outra)
  assert.equal(posterSize('data:image/png;base64,AAAA', 'w342'), 'data:image/png;base64,AAAA')
})
