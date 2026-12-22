// Relay do provedor (Deno Deploy ou qualquer host fora da Cloudflare). O provedor barra o IP de saida da Cloudflare
// (provado em 14/12/2026: o mesmo codigo logou saindo de casa e deu 403 pelo Worker). O Worker manda cada pedido ao
// provedor para ca (RELAY_URL) e o relay o repete de outro IP. So GET, so os dominios do provedor.
const HOSTS = /^(drextcdn|drexadn|quarvixel|trastcdn)\.online$/i
const PASS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'retry-after', 'location']

async function handler(request) {
  if (request.method !== 'GET') return new Response('method not allowed', { status: 405 })
  let target
  try {
    target = new URL(new URL(request.url).searchParams.get('u'))
  } catch {
    return new Response('bad url', { status: 400 })
  }
  if (target.protocol !== 'http:' || !HOSTS.test(target.hostname)) return new Response('host not allowed', { status: 403 })
  const headers = { 'user-agent': request.headers.get('user-agent') || 'Mozilla/5.0' }
  const range = request.headers.get('range')
  if (range) headers.range = range
  // O prazo vale so ate o provedor comecar a responder: AbortSignal.timeout cortava o video no meio aos 20 s.
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 20_000)
  try {
    const up = await fetch(target, { headers, redirect: 'manual', signal: ctrl.signal })
    const out = new Headers()
    for (const k of PASS) if (up.headers.has(k)) out.set(k, up.headers.get(k))
    return new Response(up.body, { status: up.status, headers: out })
  } catch {
    return new Response('upstream fetch failed', { status: 502 })
  } finally {
    clearTimeout(timer)
  }
}

globalThis.__relayHandler = handler
if (typeof Deno !== 'undefined') Deno.serve(handler)
