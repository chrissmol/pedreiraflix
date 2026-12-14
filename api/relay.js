// Entrada do relay na Vercel (plano Hobby, gratis, sem cartao): /api/relay?u=<url do provedor>. A logica e a de relay/relay.js.
import { Readable } from 'node:stream'
import '../relay/relay.js'

export default async function (req, res) {
  const request = new Request(new URL(req.url, `https://${req.headers.host}`), { method: req.method, headers: req.headers })
  const out = await globalThis.__relayHandler(request)
  res.statusCode = out.status
  out.headers.forEach((v, k) => res.setHeader(k, v))
  if (out.body) Readable.fromWeb(out.body).pipe(res)
  else res.end()
}
