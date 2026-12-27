// Cloudflare Worker: serves the built site (ASSETS) and the same /api proxy as server/index.js.
// SSRF/open-relay protection blocks private/internal addresses (mirrors server/index.js's DNS-based
// check) instead of an ALLOWED_HOSTS allowlist — a fixed host allowlist doesn't work here because a
// real Xtream catalog legitimately hotlinks poster/logo images from many different public hosts (TMDB,
// image hosts, the provider's own CDN...), all decided by the provider, not by us. Video/API calls
// always target the single host the user typed at login, so this is no less safe for those; images
// just needed the same "block internal, allow public" policy dev already had instead of a strict list.

import { junto } from './junto.js'
import { f1Next } from './f1.js'
import { d1Store, parear } from './pareamento.js'
import { d1Store as telasStore, telas } from './telas.js'
import { molTv } from './moltv.js'
import { openSession, panelBase, proxiedRef, sealSession, targetFor } from './streamSession.js'

// Workers send no User-Agent by default and Xtream panels commonly answer 404 to that.
const UPSTREAM_HEADERS = { 'user-agent': 'Mozilla/5.0' }
// So para a tela /diagnostico (?ua=nome): descobre se o 403 do provedor depende do user agent ou do IP do Worker.
const DIAG_UAS = {
  vlc: 'VLC/3.0.20 LibVLC/3.0.20',
  okhttp: 'okhttp/4.12.0',
  chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  vazio: '',
}
// Cabecalhos de navegador (Accept, idioma): o 403 pode depender deles e nao so do user agent.
const DIAG_NAVEGADOR = { 'user-agent': DIAG_UAS.chrome, accept: 'application/json, text/plain, */*', 'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8', 'accept-encoding': 'identity' }

// Applied to every response this Worker returns (site and API alike). No inline <script> exists in the
// build (Vite emits external, hashed <script type="module"> files) other than the ::cue subtitle style
// tag and the Cast SDK's own bootstrap, both covered by 'unsafe-inline'/the gstatic.com allowance below.
// style-src still needs 'unsafe-inline': the app intentionally uses React's `style={{...}}` prop in
// several UI spots (avatar colors, progress bars, EPG grid offsets), and browsers enforce CSP against
// those inline style applications when playback/catalog screens render. connect-src/media-src are 'self' plus Google's
// Cast sender origin — video/API calls otherwise go through our own /api/* proxy only, never straight to
// the IPTV provider. www.gstatic.com is the Chromecast sender SDK (lib/cast.ts) — untested against real
// Cast hardware (no device available here), so if casting doesn't work end to end, check the browser
// console for a *different* blocked CSP origin the SDK needs and add it here.
const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self' https://www.gstatic.com",
    // A Inter e do proprio app (/fonts, ver index.html): sem Google Fonts nem origem extra para estilo e fonte.
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data:",
    // 127.0.0.1:*: servidor de video do app do Windows (src-tauri/src/direto.rs; porta sorteada, exige token). O APK nao precisa: a WebView responde na mesma origem (Direto.java).
    "connect-src 'self' https://www.gstatic.com http://127.0.0.1:*",
    // blob: is hls.js's own delivery mechanism (MediaSource + a blob: object URL as video.src) for every
    // .m3u8 stream — live channels always go through it, so without this every live channel hung forever
    // ("loading media... violates media-src") while direct-file VOD (mp4/ts) kept working fine.
    "media-src 'self' blob: http://127.0.0.1:*",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  // microphone=(self): busca por voz (src/lib/voz.ts) no Chrome e no Safari; nada de fora pode pedir o microfone.
  'permissions-policy': 'geolocation=(), microphone=(self), camera=(), usb=(), payment=()',
  // No X-Frame-Options: frame-ancestors above already covers it and is the modern replacement.
}

// `run_worker_first: true` (wrangler.jsonc) routes every asset request through this Worker instead of
// letting Cloudflare's edge serve them directly — necessary so the security headers above actually land
// on the page (see the commit that added it), but Cloudflare's default asset headers underneath are
// `Cache-Control: max-age=0, must-revalidate`, which was invisibly making the browser re-validate every
// single JS/CSS file on every load. Vite content-hashes every filename under /assets/ (a changed file
// gets a new URL), so those are safe to cache for a full year with `immutable` — the single biggest,
// purely-mechanical fix available for load time on repeat visits.
function withCacheHeaders(headers, pathname) {
  if (pathname.startsWith('/assets/')) headers.set('cache-control', 'public, max-age=31536000, immutable')
  // /fonts/ leva a versao no nome (inter-v20-latin): seguro cachear por um ano.
  else if (pathname.startsWith('/fonts/')) headers.set('cache-control', 'public, max-age=31536000, immutable')
  else if (/\.(?:png|svg|ico)$/.test(pathname)) headers.set('cache-control', 'public, max-age=86400')
}

function withSecurityHeaders(response, pathname) {
  const headers = new Headers(response.headers)
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v)
  if (pathname) withCacheHeaders(headers, pathname)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

// Self-contained per-IP throttle: no KV/Durable Object binding required, so it works on the free Workers
// plan too. State lives in the isolate's module scope, which Cloudflare keeps warm across many requests
// under normal traffic (not persisted, not shared across edge locations/isolates) — a soft, best-effort
// brake on sustained abuse from one IP, not a hard guarantee. Limits are generous by design: live HLS
// alone can mean several segment requests every few seconds per viewer.
const rateBuckets = new Map()
function isRateLimited(ip, key, limit, windowMs) {
  const now = Date.now()
  // Opportunistic cleanup instead of a timer (Workers don't run background timers outside a request):
  // once the map gets big enough that it's worth the pass, drop anything from an already-closed window.
  if (rateBuckets.size > 5000) {
    for (const [k, b] of rateBuckets) if (now - b.start > windowMs) rateBuckets.delete(k)
  }
  const bucketKey = `${ip}:${key}`
  const bucket = rateBuckets.get(bucketKey)
  if (!bucket || now - bucket.start > windowMs) {
    rateBuckets.set(bucketKey, { start: now, count: 1 })
    return false
  }
  bucket.count++
  return bucket.count > limit
}

// Workers have no synchronous DNS-lookup API like Node's `dns.lookup` (a DNS-over-HTTPS round trip
// before every request would add real latency to every HLS segment/image fetch), so this is a literal
// check on IP-literal hosts only — it can't catch a public-looking hostname that resolves to a private
// IP (DNS rebinding). Acceptable here because every URL this proxy ever fetches comes from the response
// of the Xtream panel the user themselves configured, never from arbitrary third-party/client input.
function isPrivateAddress(hostname) {
  const h = hostname.toLowerCase()
  if (h === 'localhost') return true
  if (h.includes(':')) {
    // IPv6 literal
    return h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('::ffff:127.')
  }
  const parts = h.split('.').map(Number)
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p))) return false // not an IPv4 literal — allow (public hostname)
  const [a, b] = parts
  if (a === 127) return true // loopback
  if (a === 10) return true // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true // RFC1918
  if (a === 192 && b === 168) return true // RFC1918
  if (a === 169 && b === 254) return true // link-local incl. cloud metadata
  if (a === 0) return true
  if (a >= 224) return true // multicast/reserved
  return false
}

function isAllowed(url) {
  return (url.protocol === 'http:' || url.protocol === 'https:') && !isPrivateAddress(url.hostname)
}

// O Worker nao acessa IP puro: a Cloudflare responde 403 "error code: 1003". Canais do provedor redirecionam
// para http://203.0.113.7/... (visto numa conta real, 09/10), entao os redirecionamentos sao seguidos
// aqui, cada salto passa pelo isAllowed, e o IP vira <ip>.nip.io (DNS publico que responde o proprio IP).
// shortcut: depende do nip.io; se ele sair do ar, trocar por sslip.io (mesmo formato).
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/
const MAX_REDIRECTS = 5
// Respostas que vieram depois de seguir um redirecionamento (ver stream()).
const followed = new WeakSet()
const viaRelay = new WeakMap() // resposta vinda do relay -> { diag: texto do header x-diag, url: endereco no provedor (up.url seria o do relay) }

// RELAY_URL (opcional): o provedor barra o IP de saida da Cloudflare (403); nesse caso o pedido e repetido por um relay
// fora dela (relay/relay.js). Sem a variavel, tudo continua direto como antes.
let relayUrl = ''
// Os mesmos dominios que relay/relay.js aceita (tests/worker/relay.test.mjs confere). O 403 de outro host (capa que o ibb.co
// recusa, painel de outro provedor) nao passa pelo relay: ele recusaria sempre, e o host ficava 10 min sem carregar nada.
const RELAY_HOSTS = /^(drextcdn|drexadn|quarvixel|trastcdn)\.online$/i
const RELAY_TENTATIVAS = 3 // 27/12: eram 5 (1 direto + 5 relay = 6 pedidos ao provedor por chamada, ~150 por abertura em recusa geral); 14/12 a 2a ja passava
// Conta que levou 403 em TODAS as tentativas (direto + relay): por 20 s as demais chamadas dela respondem 403 sem tocar no provedor. Vale por isolate.
const RECUSA_GERAL_MS = 20_000
const recusaGeral = new Map()
// Host que ja deu 403 direto: por 10 min vai direto pelo relay (poupa 1 pedido por chamada ao provedor). Vale por isolate.
const diretoBarrado = new Map()

async function fetchFollowing(target, init) {
  let url = new URL(target)
  for (let hop = 0; ; hop++) {
    if (!isAllowed(url)) return new Response('host not allowed', { status: 403 })
    const reach = new URL(url)
    if (IPV4.test(reach.hostname)) reach.hostname += '.nip.io'
    const temRelay = relayUrl && url.protocol === 'http:' && RELAY_HOSTS.test(url.hostname)
    const contaKey = temRelay ? `${url.hostname}|${url.searchParams.get('username') || url.pathname.split('/')[2] || ''}` : ''
    if (temRelay && !init.semPausa && (recusaGeral.get(contaKey) ?? 0) > Date.now()) { // semPausa: o teste de diagnostico mostra o provedor de verdade
      const pausada = new Response('403', { status: 403 })
      viaRelay.set(pausada, { url: url.toString(), diag: 'direto=403;relay=403;tentativas=0;pausa=20s' })
      return pausada
    }
    const pulaDireto = temRelay && (diretoBarrado.get(url.hostname) ?? 0) > Date.now()
    let res = pulaDireto ? new Response(null, { status: 403 }) : await fetch(reach, { ...init, redirect: 'manual' })
    // 403 direto + relay configurado: o provedor barra o IP da Cloudflare, tenta de novo pelo relay (so quem e barrado paga o desvio).
    if (res.status === 403 && temRelay) {
      res.body?.cancel()
      if (!pulaDireto) diretoBarrado.set(url.hostname, Date.now() + 600_000)
      // O relay sai de IP de datacenter da Vercel; o "Mozilla/5.0" pelado e o que o provedor mais barra, o do navegador do Chris passou.
      const h = new Headers(init.headers)
      if (h.get('user-agent') === UPSTREAM_HEADERS['user-agent']) h.set('user-agent', DIAG_UAS.chrome)
      // Cada chamada ao relay pode sair de um IP diferente da Vercel e o provedor so barra alguns (visto em 14/12/2026:
      // o login deu 403 e as 5 sondagens seguintes deram 200): em 403 repete pelo relay, ate 8 vezes (x-diag de 15/12: 1a tentativa 403, 2a 200).
      let tentativas = 0
      let corpo = ''
      do {
        if (tentativas) await new Promise((r) => setTimeout(r, 150 * tentativas))
        tentativas++
        res = await fetch(`${relayUrl}?u=${encodeURIComponent(url)}`, { ...init, headers: h, redirect: 'manual' })
        if (res.status !== 403) break
        // So para diagnostico (tela de erro do login): o 403 que volta e do provedor (nginx) ou do relay/Vercel?
        corpo = (await res.clone().text().catch(() => '')).replace(/\s+/g, ' ').replace(/[^\x20-\x7e]/g, '').slice(0, 60)
        if (tentativas < RELAY_TENTATIVAS) res.body?.cancel()
      } while (tentativas < RELAY_TENTATIVAS)
      if (res.status === 403) recusaGeral.set(contaKey, Date.now() + RECUSA_GERAL_MS)
      viaRelay.set(res, { url: url.toString(), diag: `direto=403;relay=${res.status};tentativas=${tentativas}${corpo ? `;corpo=${corpo}` : ''}` })
    }
    const loc = res.headers.get('location')
    if (res.status < 300 || res.status > 399 || !loc || hop === MAX_REDIRECTS) {
      if (hop > 0) followed.add(res)
      return res
    }
    res.body?.cancel()
    url = new URL(loc, url)
  }
}

// Listas grandes (categorias e itens): o app baixa dezenas por abertura e o provedor barra parte dos pedidos (403).
// Guardadas no cache da Cloudflare por conta (hash de host+usuario+senha, a senha nunca e gravada): 5 min valem como
// frescas (nem pergunta ao provedor); ate 24 h servem de reserva quando o provedor recusa.
const LISTAS = new Set(['get_vod_categories', 'get_series_categories', 'get_live_categories', 'get_vod_streams', 'get_series', 'get_live_streams'])
const FRESCA_MS = 300_000
function listaCache(q, target) {
  const cache = globalThis.caches?.default
  if (!cache || q.has('ua') || !LISTAS.has(q.get('action')) || !q.get('username')) return null
  let chave
  const pronta = async () => {
    if (chave) return chave
    const raw = new TextEncoder().encode(`${target.origin}\0${q.get('username')}\0${q.get('password')}`)
    const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', raw))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const p = new URLSearchParams(target.searchParams)
    p.delete('username')
    p.delete('password')
    p.sort()
    return (chave = new Request(`https://xtream.cache/v1/${h}?${p}`))
  }
  return {
    async get() {
      const hit = await cache.match(await pronta()).catch(() => null)
      if (!hit) return null
      const em = Number(hit.headers.get('x-guardado-em')) || 0
      return {
        fresca: Date.now() - em < FRESCA_MS,
        resposta: (estado) => new Response(hit.body, { headers: { 'content-type': hit.headers.get('content-type') || 'application/json', 'x-cache': estado } }),
      }
    },
    async put(texto, tipo) {
      await cache.put(await pronta(), new Response(texto, { headers: { 'content-type': tipo, 'cache-control': 'public, max-age=86400', 'x-guardado-em': String(Date.now()) } })).catch(() => {})
    },
  }
}

// Usuario e senha chegam SO em cabecalhos (x-xtream-username/password), fora da URL — a URL aparece no console,
// na aba Rede e no wrangler tail. A query com credenciais ja nao e aceita: o app sempre carrega o HTML novo
// do servidor (service worker network-first), entao nao sobra versao antiga que ainda a use.
async function xtream(request, url, ctx) {
  const q = new URLSearchParams(url.searchParams)
  q.delete('username')
  q.delete('password')
  for (const k of ['username', 'password']) {
    const v = request.headers.get(`x-xtream-${k}`)
    if (v != null) q.set(k, v)
  }
  let target
  try {
    target = new URL(`${panelBase(q.get('base'))}/${q.get('path') || 'player_api.php'}`)
  } catch {
    return new Response('invalid base url', { status: 400 })
  }
  if (!isAllowed(target)) return new Response('host not allowed', { status: 403 })
  if (q.get('ua') === 'semcreds') { q.delete('username'); q.delete('password') } // diagnostico: o 403 vem antes de checar a conta?
  for (const [k, v] of q) if (k !== 'base' && k !== 'path') target.searchParams.set(k, v)
  let guardada = null
  try {
    const diagUa = DIAG_UAS[q.get('ua')]
    target.searchParams.delete('ua')
    const lista = listaCache(q, target)
    guardada = lista && (await lista.get())
    if (guardada?.fresca) return guardada.resposta('hit')
    const up = await fetchFollowing(target, { semPausa: q.has('ua'), headers: q.get('ua') === 'navegador' ? DIAG_NAVEGADOR : diagUa == null ? UPSTREAM_HEADERS : { 'user-agent': diagUa }, signal: AbortSignal.timeout(20_000) })
    const headers = { 'content-type': up.headers.get('content-type') || 'application/json' }
    // O "espere N segundos" do provedor no 429: o app so para de pedir pelo tempo certo se ele chegar.
    const retryAfter = up.headers.get('retry-after')
    if (retryAfter) headers['retry-after'] = retryAfter
    if (viaRelay.has(up)) { headers['x-via'] = 'relay'; headers['x-diag'] = viaRelay.get(up).diag } // diagnostico: o que o desvio pelo relay devolveu
    // Recusa/queda do provedor com copia antiga guardada: serve a copia (o catalogo quase nao muda em 24 h).
    if (!up.ok && guardada) { up.body?.cancel(); return guardada.resposta('stale') }
    if (up.ok && lista) {
      const texto = await up.text()
      // Pagina de bloqueio ou "auth: 0" com status 200 tambem e recusa: nao entra no cache por cima da copia boa.
      const boa = /^\s*[[{]/.test(texto) && !/^\s*\{\s*"user_info"/.test(texto)
      if (!boa && guardada) return guardada.resposta('stale')
      if (boa) {
        const gravar = lista.put(texto, headers['content-type'])
        if (ctx?.waitUntil) ctx.waitUntil(gravar)
        else await gravar
      }
      return new Response(texto, { status: up.status, headers })
    }
    return new Response(up.body, { status: up.status, headers })
  } catch {
    // Provedor sem resposta (20 s) ou conexao caida: a copia tambem vale aqui.
    if (guardada) return guardada.resposta('stale')
    return Response.json({ error: 'upstream fetch failed' }, { status: 502 })
  }
}

// Diagnostico (sem usuario/senha): o que o provedor responde ao Worker direto e pelo relay, para saber se o desvio esta ligado e funcionando.
async function relayCheck(url) {
  let alvo
  try {
    alvo = new URL(`${panelBase(url.searchParams.get('base'))}/player_api.php`)
  } catch {
    return new Response('invalid base url', { status: 400 })
  }
  if (!isAllowed(alvo)) return new Response('host not allowed', { status: 403 })
  const ver = async (u) => {
    try {
      const r = await fetch(u, { headers: UPSTREAM_HEADERS, redirect: 'manual', signal: AbortSignal.timeout(10_000) })
      return { status: r.status, corpo: (await r.text()).replace(/\s+/g, ' ').slice(0, 120) }
    } catch (e) {
      return { erro: String(e).slice(0, 80) }
    }
  }
  return Response.json({ relay: relayUrl ? new URL(relayUrl).host : null, direto: await ver(alvo), viaRelay: relayUrl ? await ver(`${relayUrl}?u=${encodeURIComponent(alvo)}`) : null }, { headers: { 'cache-control': 'no-store' } })
}

// Este provedor da 502/504 e picos de latencia de varios segundos sob carga — esta documentado no
// proprio projeto. O hls.js absorve isso com a politica de retry configurada no player, mas o Safari
// toca HLS nativamente (de proposito: so assim o AirPlay manda video, e nao so audio para a TV), e o
// player nativo desiste bem mais facil. Resultado relatado: o canal congela e nao volta mais.
//
// Retentar aqui transforma uma falha passageira do provedor numa resposta um pouco mais lenta, em vez de
// um erro que a TV nao tenta de novo. GET e idempotente, inclusive com Range, entao repetir e seguro.
// Nao se retenta 4xx (nao adianta) nem 429 (seria insistir em quem ja pediu para parar).
// 520-530: erros da Cloudflare na frente do provedor (origem fora do ar, DNS da origem falhando).
const RETRY_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530])
const UPSTREAM_ATTEMPTS = 3
// Medido em 02/12 (canal popular, ESPN SD): a lista do canal ficou 20 s sem resposta nenhuma. Esperar 15 s por
// tentativa (45 s no total) deixava o player parado em silencio; 8 s corta a espera e a proxima tentativa abre
// conexao nova, que costuma pegar.
const UPSTREAM_TIMEOUT_MS = 8_000

async function fetchUpstream(target, request) {
  let lastError
  for (let attempt = 0; attempt < UPSTREAM_ATTEMPTS; attempt++) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS)
    try {
      const res = await fetchFollowing(target, {
        headers: request.headers.has('range')
          ? { ...UPSTREAM_HEADERS, range: request.headers.get('range') }
          : UPSTREAM_HEADERS,
        signal: ctrl.signal,
      })
      clearTimeout(timer)
      if (!RETRY_STATUSES.has(res.status) || attempt === UPSTREAM_ATTEMPTS - 1) return res
      // Descartar explicitamente: a resposta sera substituida pela da proxima tentativa.
      res.body?.cancel()
    } catch (e) {
      clearTimeout(timer)
      lastError = e
      if (attempt === UPSTREAM_ATTEMPTS - 1) throw e
    }
    await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)))
  }
  throw lastError
}

async function stream(request, url, env) {
  let target
  let session = null
  const sid = url.searchParams.get('s')
  if (sid) {
    session = await openSession(env.STREAM_KEY, sid)
    // Chave trocada ou codigo adulterado: o app pede um codigo novo no proximo login/abertura.
    if (!session) return new Response('invalid stream session', { status: 401 })
    if (!url.searchParams.has('url')) {
      target = targetFor(session, url.searchParams.get('p'))
      if (!target) return new Response('invalid path', { status: 400 })
    }
  }
  if (!target) {
    try {
      target = new URL(url.searchParams.get('url'))
    } catch {
      return new Response('invalid url', { status: 400 })
    }
  }
  if (!isAllowed(target)) return new Response('host not allowed', { status: 403 })

  let up
  try {
    up = await fetchUpstream(target, request)
  } catch (e) {
    const timedOut = e.name === 'AbortError'
    // x-upstream-status: prova de que o provedor nao respondeu (o Diagnostico e o suporte leem isto).
    return new Response(timedOut ? 'upstream timed out' : 'upstream fetch failed', { status: timedOut ? 504 : 502, headers: { 'x-upstream-status': timedOut ? 'timeout' : 'fetch-failed' } })
  }

  // Endereco final no provedor (depois dos redirecionamentos); pelo relay, up.url e o do proprio relay.
  const finalUrl = viaRelay.get(up)?.url ?? up.url

  // Lista de canal ao vivo que o provedor redireciona (URL com token novo a cada pedido): o hls.js recarrega a lista
  // a cada ~2 s pelo endereco que pediu, e se o redirecionamento fica escondido aqui cada recarga abre uma sessao
  // nova (uma tela) no provedor. Devolvendo o redirecionamento ao navegador, ele passa a recarregar a URL final.
  if (
    followed.has(up) && up.ok && url.searchParams.get('raw') !== '1' && finalUrl && isAllowed(new URL(finalUrl)) &&
    (target.pathname.endsWith('.m3u8') || (up.headers.get('content-type') || '').includes('mpegurl'))
  ) {
    return new Response(null, { status: 302, headers: { location: proxiedRef(finalUrl, session, sid), 'cache-control': 'no-store' } })
  }

  const headers = new Headers()
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const v = up.headers.get(h)
    // content-length is wrong once the runtime has transparently decompressed the body
    if (v && !(h === 'content-length' && up.headers.get('content-encoding'))) headers.set(h, v)
  }
  if (url.searchParams.get('download') === '1') {
    const name = (url.searchParams.get('filename') || 'download').replace(/[\r\n"]/g, '_')
    headers.set('content-disposition', `attachment; filename="${name}"`)
  }
  // Posters/logos proxied through here (see proxyImage in src/lib/xtream.ts) never carried any caching
  // header, so the browser re-fetched every single poster on every visit — video/HLS explicitly isn't
  // touched here (live in particular must never be cached), only actual image responses.
  if ((headers.get('content-type') || '').startsWith('image/')) headers.set('cache-control', 'public, max-age=604800')

  // raw=1 (playlist M3U baixada para virar catalogo, nao para tocar) nao pode ser reescrita: o dev ja
  // respeitava isso, a producao nao — e cada canal virava um proxy dentro de outro.
  if (url.searchParams.get('raw') !== '1' && ((headers.get('content-type') || '').includes('mpegurl') || target.pathname.endsWith('.m3u8'))) {
    // Resolve against the final URL (after redirects) when that host is public too, otherwise keep the
    // original host (which re-redirects). Also rewrite URI="..." attributes (alt audio, subtitles, keys).
    const base = finalUrl && isAllowed(new URL(finalUrl)) ? finalUrl : target.toString()
    const proxied = (ref) => proxiedRef(new URL(ref, base).toString(), session, sid)
    const text = (await up.text())
      .split('\n')
      .map((line) => {
        const t = line.trim()
        if (!t) return line
        if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, ref) => `URI="${proxied(ref)}"`)
        return proxied(t)
      })
      .join('\n')
    headers.set('content-type', 'application/vnd.apple.mpegurl')
    headers.delete('content-length')
    return new Response(text, { status: up.status, headers })
  }
  // Prova de que o erro veio do provedor e nao do Worker (o Worker nunca gera 52x).
  if (up.status >= 500) headers.set('x-upstream-status', String(up.status))
  // Provedor que ignora o fim do Range e devolve o arquivo todo num 206 (visto: pedido bytes=0-0 voltou 0-2214057849/2214057850).
  // O Safari/iOS pede bytes=0-1 e exige exatamente esse trecho; devolvemos so o que foi pedido.
  const asked = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') || '')
  const got = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(headers.get('content-range') || '')
  if (up.status === 206 && up.body && asked && got && Number(got[2]) > Number(asked[2])) {
    const end = Number(asked[2])
    let left = end - Number(got[1]) + 1
    headers.set('content-range', `bytes ${got[1]}-${end}/${got[3]}`)
    headers.set('content-length', String(left))
    const cut = new TransformStream({
      transform(chunk, ctrl) {
        if (left <= 0) return
        ctrl.enqueue(chunk.length > left ? chunk.subarray(0, left) : chunk)
        left -= chunk.length
        if (left <= 0) ctrl.terminate()
      },
    })
    up.body.pipeTo(cut.writable).catch(() => {})
    return new Response(cut.readable, { status: 206, headers })
  }
  return new Response(up.body, { status: up.status, headers })
}

// Emite o codigo cifrado das URLs de video (ver streamSession.js). Sem o secret STREAM_KEY responde 204 e o
// app segue montando as URLs do jeito antigo.
async function streamSession(request, env) {
  let body
  try {
    body = await request.json()
  } catch {
    return new Response('invalid json', { status: 400 })
  }
  const { base, username, password } = body || {}
  if (typeof base !== 'string' || typeof username !== 'string' || typeof password !== 'string') {
    return new Response('missing fields', { status: 400 })
  }
  let origin
  try {
    origin = new URL(base)
  } catch {
    return new Response('invalid base url', { status: 400 })
  }
  if (!isAllowed(origin)) return new Response('host not allowed', { status: 403 })
  const sid = await sealSession(env.STREAM_KEY, { base, username, password })
  if (!sid) return new Response(null, { status: 204 })
  return Response.json({ sid }, { headers: { 'cache-control': 'no-store' } })
}

// Client-side error reporting: no Sentry/analytics account exists for this project, so instead of
// silently losing every crash a real user hits (the only way to learn about one used to be Christian
// noticing and describing it), the frontend POSTs uncaught errors/rejections/render crashes here (see
// src/lib/errorReporting.ts) and this just logs them with `console.error` — visible live with
// `wrangler tail` (or in the dashboard's Logs tab) without needing a third-party account or API key. It's
// not a real observability stack (no retention, no alerting, no dashboards), but it's a genuine step up
// from "no signal at all", and swapping in a real error-tracking service later only means changing this
// one function, not the frontend's reporting call site.
// Suporte (src/pages/SupportPage.tsx): guarda cada feedback no KV FEEDBACK para o Christian ler depois no painel da
// Cloudflare (Workers KV) ou com `npx wrangler kv key list --binding FEEDBACK --remote`. Tambem vai para o log.
async function feedback(request, env) {
  let body
  try {
    const text = await request.text()
    if (text.length > 8_000) return new Response('payload too large', { status: 413 })
    body = JSON.parse(text)
  } catch {
    return new Response('invalid json', { status: 400 })
  }
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined)
  const texto = str(body?.texto, 2000)?.trim()
  if (!texto) return new Response('missing texto', { status: 400 })
  const ts = new Date().toISOString()
  const item = {
    tipo: str(body.tipo, 20),
    texto,
    perfil: str(body.perfil, 60),
    conta: str(body.conta, 60),
    aparelho: str(body.aparelho, 30),
    userAgent: str(body.userAgent, 300),
    pagina: str(body.pagina, 300),
    ts,
  }
  console.log(JSON.stringify({ source: 'feedback', ...item }))
  if (!env.FEEDBACK) return new Response('feedback storage not configured', { status: 503 })
  // 180 dias: e o prazo prometido em /sobre/privacidade.html; a conta do provedor vai junto e nao deve ficar para sempre.
  // Limite diario de gravacoes do KV (429): o texto ja foi para o log acima; avisa que nao guardou em vez de estourar 500.
  try {
    await env.FEEDBACK.put(`${ts}-${crypto.randomUUID().slice(0, 8)}`, JSON.stringify(item), { expirationTtl: 180 * 86400 })
  } catch {
    return new Response('feedback storage unavailable', { status: 503 })
  }
  return new Response(null, { status: 204 })
}

// Favoritos e progresso iguais em todos os aparelhos (src/components/LibrarySync.tsx). A chave e um hash que o app
// faz de servidor+usuario+senha: aqui nunca chega login nenhum, e sem o login nao da para adivinhar a chave.
// O app junta os dados (ultimo vence) e manda o resultado inteiro; isto so guarda e devolve.
let syncTable
const telasStores = new WeakMap()
const pareamentoStores = new WeakMap() // por banco D1: a tabela e criada uma vez por isolate
async function sync(request, env) {
  const key = request.headers.get('x-sync-key') || ''
  if (!/^[0-9a-f]{64}$/.test(key)) return new Response('invalid key', { status: 400 })
  if (!env.SYNC) return new Response('sync storage not configured', { status: 503 })
  syncTable ??= env.SYNC.prepare('CREATE TABLE IF NOT EXISTS library (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)')
    .run()
    .catch((err) => {
      syncTable = undefined
      throw err
    })
  await syncTable
  if (request.method === 'GET') {
    const row = await env.SYNC.prepare('SELECT data FROM library WHERE key = ?').bind(key).first()
    return new Response(row?.data ?? '{}', { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
  }
  const text = await request.text()
  if (text.length > 512_000) return new Response('payload too large', { status: 413 })
  try {
    const body = JSON.parse(text)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
  } catch {
    return new Response('invalid json', { status: 400 })
  }
  await env.SYNC.prepare('INSERT INTO library (key, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
    .bind(key, text, Date.now())
    .run()
  return new Response(null, { status: 204 })
}

// Codigo do grupo: com o secret GROUP_CODE, o proxy (/api/xtream, /api/session e /api/stream sem sessao cifrada) so
// atende quem ja digitou o codigo uma vez no aparelho. Sem o secret tudo segue aberto, como antes. O cookie guarda o
// hash do codigo, nao o codigo; trocar o secret desloga todo mundo do grupo. /api/stream com `s` passa sem cookie
// porque a sessao so sai do /api/session (que ja exige o codigo) e o Chromecast/AirPlay buscam o video sem cookie.
const GRUPO_COOKIE = 'pf_grupo'
async function grupoToken(code) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`pedreiraflix-grupo:${code.trim().toLowerCase()}`))
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
async function noGrupo(request, env) {
  if (!env.GROUP_CODE) return true
  const cookie = (request.headers.get('cookie') || '').split(/;\s*/).find((c) => c.startsWith(`${GRUPO_COOKIE}=`))
  const esperado = await grupoToken(env.GROUP_CODE)
  // x-grupo: o mesmo hash guardado pelo app, para o navegador da TV Samsung que nao guarda o cookie (loop do codigo, 30/10).
  // g na URL: <img> nao manda header, e sem cookie (TV) as capas e logos do proxy davam 401 e viravam so a inicial (31/10).
  return cookie?.slice(GRUPO_COOKIE.length + 1) === esperado || request.headers.get('x-grupo') === esperado || new URL(request.url).searchParams.get('g') === esperado
}
const foraDoGrupo = () => new Response('codigo do grupo', { status: 401 })

async function grupo(request, env) {
  if (request.method === 'GET') {
    return Response.json({ required: !!env.GROUP_CODE, ok: await noGrupo(request, env) }, { headers: { 'cache-control': 'no-store' } })
  }
  let codigo
  try {
    codigo = (await request.json())?.codigo
  } catch {
    return new Response('invalid json', { status: 400 })
  }
  if (!env.GROUP_CODE) return new Response(null, { status: 204 })
  if (typeof codigo !== 'string' || (await grupoToken(codigo)) !== (await grupoToken(env.GROUP_CODE))) {
    return new Response('codigo errado', { status: 403 })
  }
  // 400 dias e o maximo que o Chrome aceita; Path=/api porque so o proxy confere.
  const cookie = `${GRUPO_COOKIE}=${await grupoToken(env.GROUP_CODE)}; Path=/api; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax`
  return Response.json({ token: await grupoToken(env.GROUP_CODE) }, { headers: { 'set-cookie': cookie, 'cache-control': 'no-store' } })
}

async function logError(request) {
  let body
  try {
    // Hard cap so a malicious/broken client can't use this as a free storage/log-flooding endpoint.
    const text = await request.text()
    if (text.length > 8_000) return new Response('payload too large', { status: 413 })
    body = JSON.parse(text)
  } catch {
    return new Response('invalid json', { status: 400 })
  }
  const { kind, message, stack, url: pageUrl, userAgent } = body || {}
  if (typeof message !== 'string' || !message) return new Response('missing message', { status: 400 })
  console.error(
    JSON.stringify({
      source: 'client',
      kind: typeof kind === 'string' ? kind.slice(0, 40) : 'error',
      message: message.slice(0, 500),
      stack: typeof stack === 'string' ? stack.slice(0, 2000) : undefined,
      url: typeof pageUrl === 'string' ? pageUrl.slice(0, 300) : undefined,
      userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 200) : undefined,
      ts: new Date().toISOString(),
    }),
  )
  return new Response(null, { status: 204 })
}

// IMDb's own rating (far more votes than TMDB's) via OMDb, keyed by the IMDb id TMDB already returns.
// Optional like TMDB: needs the OMDB_KEY secret (free tier, 1,000 lookups/day — the posters ask for it too,
// so tmdb() below keeps each answer in the NOTAS KV and every title costs one lookup a month, not one per
// person per day). Any failure just means no IMDb badge, never a broken page. null = the title has no IMDb
// rating; undefined = we couldn't ask (no key, OMDb down or over its daily limit), so nothing gets cached.
async function imdbRating(imdbId, env) {
  if (!env.OMDB_KEY) return undefined
  if (!/^tt\d+$/.test(imdbId || '')) return null
  const result = await omdbLookup(imdbId, env)
  // So no log (wrangler tail): contar no KV gastava 1 das 1.000 gravacoes do dia por capa, e sem elas o feedback se perde.
  console.log(JSON.stringify({ source: 'omdb', outcome: result === undefined ? 'failed' : result === null ? 'noRating' : 'rated' }))
  return result
}

// Titulo com poucos votos (lancamento novo) muda muito a nota: 173 votos mostraram 8.2 no app enquanto o IMDb ja dava 4.2.
// Por isso a nota vale pouco quando ha poucos votos e mais quando e estavel. Sem nota: 3 dias (a nota nova assume logo).
// Abaixo disto o OMDb costuma estar atrasado em relacao ao IMDb (Authentic Games: OMDb 8.2 com 79 votos, IMDb 4.2 com 173):
// melhor nao mostrar nota nenhuma (nem a do TMDB) do que uma errada. Votos desconhecidos (null) nao escondem.
const MIN_VOTES = 1000
const ratingDays = (votes) => (votes == null ? 30 : votes >= 50000 ? 30 : votes >= 1000 ? 7 : 2)
// Fresca = tem a hora em que o OMDb foi perguntado (ratedAt) e ainda esta dentro do prazo; entradas antigas nao tem e sao refeitas.
const ratingFresh = (saved) => Date.now() - (saved?.ratedAt || 0) < (saved.imdbRating ? ratingDays(saved.imdbVotes) : 3) * 86400000

async function omdbLookup(imdbId, env) {
  try {
    const res = await fetch(`https://www.omdbapi.com/?${new URLSearchParams({ i: imdbId, apikey: String(env.OMDB_KEY).trim() })}`, {
      signal: AbortSignal.timeout(5000),
    })
    const data = res.ok ? await res.json() : null
    if (!data || data.Response === 'False') return undefined
    return /^\d+(\.\d)?$/.test(data.imdbRating || '') ? { rating: data.imdbRating, votes: Number(String(data.imdbVotes).replace(/,/g, '')) || null } : null
  } catch {
    return undefined
  }
}

// Series cast and episode thumbnails from TVmaze (free, no key; CC BY-SA, so the app credits it), keyed by
// the IMDb id TMDB already gives us so a same-name show never fills in the wrong pictures. Only plugs gaps
// the provider leaves; English summaries/titles are left out on purpose (the app is pt-BR). cf.cacheTtl
// caches the subrequests at Cloudflare's edge, keeping us far under TVmaze's 20 calls/10s limit.
async function tvmaze(imdbId) {
  if (!/^tt\d+$/.test(imdbId || '')) return null
  try {
    const get = (path) => fetch(`https://api.tvmaze.com${path}`, { cf: { cacheTtl: 86400 }, signal: AbortSignal.timeout(5000) })
    const found = await get(`/lookup/shows?imdb=${imdbId}`)
    const id = found.ok ? (await found.json()).id : null
    if (!id) return null
    const show = await get(`/shows/${id}?embed[]=episodes&embed[]=cast`)
    if (!show.ok) return null
    const { episodes = [], cast = [] } = (await show.json())._embedded || {}
    const episodeImages = {}
    for (const e of episodes) if (e.image?.medium) episodeImages[`${e.season}x${e.number}`] = e.image.medium
    const names = cast.slice(0, 8).map((c) => c.person?.name).filter(Boolean)
    return { cast: names.length ? names.join(', ') : null, episodeImages }
  } catch {
    return null
  }
}

// Cache das respostas de TMDB/OMDb/IA (tmdb, sinopse, resumo). Cada poster na tela e um titulo novo, entao gravar no
// KV estourava as 1.000 gravacoes/dia do plano gratis (put = 429 ate 00:00 UTC). A Cache API do edge nao tem limite de
// gravacao: e ela que recebe os puts. O KV NOTAS so e lido (entradas antigas, 100 mil leituras/dia) e copiado para
// a Cache API. shortcut: a Cache API e por data center e pode ser despejada; quem perder so refaz a consulta, e o
// OMDb limita 1.000/dia. Sem `caches` (testes em Node) cai no KV.
const notasUrl = (key) => new Request(`https://notas.pedreiraflix.invalid/${encodeURIComponent(key)}`)
async function notasGet(env, key) {
  const cache = globalThis.caches?.default
  const hit = await cache?.match(notasUrl(key)).catch(() => null)
  if (hit) return hit.json()
  const saved = await env.NOTAS?.get(key, 'json').catch(() => null)
  if (saved && cache) await notasPut(env, key, saved)
  return saved
}
async function notasPut(env, key, body, days = 30) {
  const cache = globalThis.caches?.default
  if (!cache) return env.NOTAS?.put(key, JSON.stringify(body), { expirationTtl: days * 86400 }).catch(() => {})
  await cache.put(notasUrl(key), Response.json(body, { headers: { 'cache-control': `public, max-age=${days * 86400}` } })).catch(() => {})
}

// Optional movie-metadata enrichment (genre/year/rating/plot) from TMDB, which Xtream only half-fills.
// Needs the TMDB_TOKEN secret (v4 "API Read Access Token"); without it, or with no match, answers 204 and
// the app just shows what the provider sent. The token stays server-side — never reaches the browser.
async function tmdb(url, env) {
  const title = (url.searchParams.get('title') || '').slice(0, 200)
  const year = url.searchParams.get('year') || ''
  // x-tmdb says why there's no data (never the token), so a silent 204 in production is diagnosable with curl.
  const none = (why) => new Response(null, { status: 204, headers: { 'x-tmdb': why } })
  if (!title) return none('no-title')
  if (!env.TMDB_TOKEN) return none('no-token')
  // A v4 read token is a JWT: exactly 3 dot-separated parts, no whitespace. Reporting only that shape (never
  // the value, not even its length) is what tells a 401 caused by a bad paste — a doubled paste shows 5
  // parts, a copied line break shows ws=1 — apart from a genuinely wrong/revoked token.
  const raw = String(env.TMDB_TOKEN)
  const token = raw.trim()
  const shape = `parts=${token.split('.').length},ws=${Number(raw !== token || /\s/.test(token))}`
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json' }
  const get = (path, params) => fetch(`https://api.themoviedb.org/3${path}?${new URLSearchParams(params)}`, { headers })

  // kind=tv: series. TMDB names the same things differently there (first_air_date, first_air_date_year) and
  // only hands out the IMDb id through external_ids.
  const tv = url.searchParams.get('kind') === 'tv'
  const cacheKey = `tmdb:${tv ? 'tv' : 'movie'}:${title.toLowerCase()}:${year}`
  const answer = (body) => Response.json(body, { headers: { 'cache-control': 'public, max-age=86400' } })
  const saved = await notasGet(env, cacheKey)
  // Guardado antes do logo, da classificacao e do elenco: refaz so o TMDB e reaproveita a nota (o OMDb so da 1.000/dia).
  if (saved && 'cast' in saved && ratingFresh(saved)) return answer(saved)
  const yearParam = /^\d{4}$/.test(year) ? { [tv ? 'first_air_date_year' : 'year']: year } : {}
  const search = await get(tv ? '/search/tv' : '/search/movie', { query: title, language: 'pt-BR', ...yearParam })
  const hit = search.ok ? (await search.json()).results?.[0] : null
  if (!hit) return saved ? answer(saved) : none(search.ok ? 'no-match' : `search-${search.status} ${shape}`)
  // Logo do titulo e classificacao indicativa vem no mesmo pedido (append_to_response), sem consulta a mais.
  const details = await get(tv ? `/tv/${hit.id}` : `/movie/${hit.id}`, {
    language: 'pt-BR',
    append_to_response: tv ? 'external_ids,images,content_ratings,credits' : 'images,release_dates,credits',
    include_image_language: 'pt,en,null',
  })
  if (!details.ok) return saved ? answer(saved) : none(`details-${details.status}`)
  const d = await details.json()
  const firstDate = tv ? d.first_air_date : d.release_date
  const fresh = saved && ratingFresh(saved)
  const asked = fresh ? undefined : await imdbRating(tv ? d.external_ids?.imdb_id : d.imdb_id, env)
  // OMDb fora do ar ou sem chave: mantem a nota que ja tinhamos (mesmo velha) em vez de sumir com ela.
  const imdb = asked === undefined ? saved?.imdbRating : asked?.rating ?? null
  const votes = asked ? asked.votes : saved?.imdbVotes ?? null
  const hide = votes != null && votes < MIN_VOTES
  const logos = d.images?.logos || []
  const logo = ['pt', 'en', null].map((lang) => logos.find((l) => l.iso_639_1 === lang)).find(Boolean)?.file_path
  const br = (tv ? d.content_ratings?.results : d.release_dates?.results)?.find((r) => r.iso_3166_1 === 'BR')
  const certification = tv ? br?.rating : br?.release_dates?.map((r) => r.certification).find(Boolean)
  const body = {
    genres: (d.genres || []).map((g) => g.name),
    year: firstDate ? firstDate.slice(0, 4) : null,
    rating: hide ? null : d.vote_average || null,
    overview: d.overview || null,
    imdbRating: hide ? null : imdb ?? null,
    imdbVotes: votes,
    ratedAt: asked !== undefined ? Date.now() : fresh ? saved.ratedAt : 0,
    logo: logo ? `https://image.tmdb.org/t/p/w500${logo}` : null,
    certification: /^(L|10|12|14|16|18)$/.test(certification || '') ? certification : null,
    // Elenco na ordem de creditos do TMDB, com foto e personagem (a tela mostra os primeiros e deixa o resto expandir).
    cast: (d.credits?.cast || [])
      .filter((c) => c.name)
      .slice(0, 30)
      .map((c) => ({ name: c.name, character: c.character || null, photo: c.profile_path ? `https://image.tmdb.org/t/p/w185${c.profile_path}` : null })),
    ...(tv ? { tvmaze: await tvmaze(d.external_ids?.imdb_id) } : {}),
  }
  // So grava se o OMDb respondeu agora ou a nota guardada ainda vale; a validade e a de ratingFresh (o KV so limpa o resto).
  if (body.ratedAt) await notasPut(env, cacheKey, body, 30)
  return answer(body)
}

// Generos dos filmes: a lista do provedor nao traz o campo, so o tmdb_id. O app pergunta, por genero, quais filmes
// populares do TMDB sao daquele genero e cruza pelo tmdb_id com o catalogo. Uma resposta por genero (ate 8 paginas
// de 20), guardada no cache; sem token ou com erro: 204 e o app fica nas categorias do provedor.
async function generos(url, env) {
  const none = (why) => new Response(null, { status: 204, headers: { 'x-tmdb': why } })
  const genre = url.searchParams.get('genre') || ''
  if (!/^\d{1,6}$/.test(genre)) return none('bad-genre')
  if (!env.TMDB_TOKEN) return none('no-token')
  const key = `generos:movie:${genre}`
  const answer = (body) => Response.json(body, { headers: { 'cache-control': 'public, max-age=86400' } })
  const saved = await notasGet(env, key)
  if (saved) return answer(saved)
  const headers = { authorization: `Bearer ${String(env.TMDB_TOKEN).trim()}`, accept: 'application/json' }
  const pages = await Promise.all(
    [1, 2, 3, 4, 5, 6, 7, 8].map((page) =>
      fetch(`https://api.themoviedb.org/3/discover/movie?${new URLSearchParams({ with_genres: genre, sort_by: 'popularity.desc', 'vote_count.gte': '50', language: 'pt-BR', page: String(page) })}`, { headers }),
    ),
  )
  if (!pages[0].ok) return none(`discover-${pages[0].status}`)
  const ids = (await Promise.all(pages.filter((r) => r.ok).map((r) => r.json()))).flatMap((d) => (d.results || []).map((r) => r.id))
  const body = { ids }
  // Pagina recusada (429 do TMDB): responde o que tem, mas nao guarda a lista incompleta por 30 dias.
  if (!pages.every((r) => r.ok)) return Response.json(body, { headers: { 'cache-control': 'no-store' } })
  await notasPut(env, key, body)
  return answer(body)
}

// Streaming (Netflix, Globoplay...): o provedor nao diz onde o titulo passa. O app pergunta, por plataforma, quais
// titulos populares o TMDB lista nela no Brasil (discover com watch providers, so assinatura) e cruza pelo tmdb_id.
// Mesmo estilo e cota de /api/generos; sem token ou com erro: 204 e as fileiras de streaming nao aparecem.
async function streaming(url, env) {
  const none = (why) => new Response(null, { status: 204, headers: { 'x-tmdb': why } })
  const provider = url.searchParams.get('provider') || ''
  if (!/^\d{1,6}$/.test(provider)) return none('bad-provider')
  if (!env.TMDB_TOKEN) return none('no-token')
  const kind = url.searchParams.get('kind') === 'tv' ? 'tv' : 'movie'
  const key = `streaming:${kind}:${provider}`
  const answer = (body) => Response.json(body, { headers: { 'cache-control': 'public, max-age=86400' } })
  const saved = await notasGet(env, key)
  if (saved) return answer(saved)
  const headers = { authorization: `Bearer ${String(env.TMDB_TOKEN).trim()}`, accept: 'application/json' }
  const pages = await Promise.all(
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((page) =>
      fetch(
        `https://api.themoviedb.org/3/discover/${kind}?${new URLSearchParams({ with_watch_providers: provider, watch_region: 'BR', with_watch_monetization_types: 'flatrate', sort_by: 'popularity.desc', language: 'pt-BR', page: String(page) })}`,
        { headers },
      ),
    ),
  )
  if (!pages[0].ok) return none(`discover-${pages[0].status}`)
  const ids = (await Promise.all(pages.filter((r) => r.ok).map((r) => r.json()))).flatMap((d) => (d.results || []).map((r) => r.id))
  const body = { ids }
  if (!pages.every((r) => r.ok)) return Response.json(body, { headers: { 'cache-control': 'no-store' } })
  await notasPut(env, key, body)
  return answer(body)
}

// "Em alta": a lista de tendencias da semana do TMDB (mundial; o TMDB nao tem uma so do Brasil). So nomes: o app
// mostra o que existir no catalogo de cada um. Sem token ou com erro: 204 e a fileira nao aparece.
async function trending(url, env) {
  const none = (why) => new Response(null, { status: 204, headers: { 'x-tmdb': why } })
  if (!env.TMDB_TOKEN) return none('no-token')
  const tv = url.searchParams.get('kind') === 'tv'
  const headers = { authorization: `Bearer ${String(env.TMDB_TOKEN).trim()}`, accept: 'application/json' }
  const pages = await Promise.all(
    [1, 2].map((page) => fetch(`https://api.themoviedb.org/3/trending/${tv ? 'tv' : 'movie'}/week?language=pt-BR&page=${page}`, { headers })),
  )
  if (!pages[0].ok) return none(`trending-${pages[0].status}`)
  const results = (await Promise.all(pages.filter((r) => r.ok).map((r) => r.json()))).flatMap((d) => d.results || [])
  // Nome em portugues e o original, nessa ordem: o provedor usa um ou outro.
  const titles = [...new Set(results.flatMap((r) => (tv ? [r.name, r.original_name] : [r.title, r.original_title])).filter(Boolean))]
  return Response.json({ titles }, { headers: { 'cache-control': 'public, max-age=21600' } })
}

// "Da mesma saga": a colecao do TMDB a que o filme pertence (Velozes e Furiosos, Harry Potter...), na ordem de
// lancamento. So nomes e anos: o app mostra os que existem no catalogo. Sem token, sem colecao ou erro: 204.
async function saga(url, env) {
  const none = (why) => new Response(null, { status: 204, headers: { 'x-tmdb': why } })
  const title = (url.searchParams.get('title') || '').trim().slice(0, 200)
  const year = url.searchParams.get('year') || ''
  if (!title) return none('no-title')
  if (!env.TMDB_TOKEN) return none('no-token')
  const headers = { authorization: `Bearer ${String(env.TMDB_TOKEN).trim()}`, accept: 'application/json' }
  const get = (path, params) => fetch(`https://api.themoviedb.org/3${path}?${new URLSearchParams(params)}`, { headers })
  const search = await get('/search/movie', { query: title, language: 'pt-BR', ...(/^\d{4}$/.test(year) ? { year } : {}) })
  const hit = search.ok ? (await search.json()).results?.[0] : null
  if (!hit) return none(search.ok ? 'no-match' : `search-${search.status}`)
  const details = await get(`/movie/${hit.id}`, { language: 'pt-BR' })
  const collection = details.ok ? (await details.json()).belongs_to_collection : null
  if (!collection?.id) return none(details.ok ? 'sem-saga' : `details-${details.status}`)
  const res = await get(`/collection/${collection.id}`, { language: 'pt-BR' })
  if (!res.ok) return none(`collection-${res.status}`)
  const parts = ((await res.json()).parts || [])
    .filter((p) => p.release_date)
    .sort((a, b) => a.release_date.localeCompare(b.release_date))
    .map((p) => ({ title: p.title || '', original: p.original_title || '', year: p.release_date.slice(0, 4) }))
  if (parts.length < 2) return none('saga-curta')
  return Response.json({ name: collection.name, parts }, { headers: { 'cache-control': 'public, max-age=86400' } })
}

// Busca por ator ou diretor: o TMDB acha a pessoa e devolve os filmes/series dela; o app mostra os que existem no
// catalogo. So vale pessoa cujo nome tem todas as palavras digitadas ("matrix" nao vira um ator chamado Matrix X).
// Sem token, sem pessoa ou erro: 204 e a busca fica so pelo titulo.
async function person(url, env) {
  const none = (why) => new Response(null, { status: 204, headers: { 'x-tmdb': why } })
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80)
  if (q.length < 3) return none('curto')
  if (!env.TMDB_TOKEN) return none('no-token')
  const headers = { authorization: `Bearer ${String(env.TMDB_TOKEN).trim()}`, accept: 'application/json' }
  const get = (path, params) => fetch(`https://api.themoviedb.org/3${path}?${new URLSearchParams(params)}`, { headers })
  const plain = (v) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const words = plain(q).split(/\s+/)
  const search = await get('/search/person', { query: q, language: 'pt-BR' })
  if (!search.ok) return none(`search-${search.status}`)
  const hit = ((await search.json()).results || []).find((p) => {
    const name = plain(p.name || '').split(/\s+/)
    return words.every((w) => name.some((n) => n.startsWith(w)))
  })
  if (!hit) return none('no-match')
  const credits = await get(`/person/${hit.id}/combined_credits`, { language: 'pt-BR' })
  if (!credits.ok) return none(`credits-${credits.status}`)
  const c = await credits.json()
  const directing = hit.known_for_department === 'Directing'
  const works = directing ? (c.crew || []).filter((w) => w.job === 'Director') : c.cast || []
  works.sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
  // Nome em portugues e o original: o provedor usa um ou outro.
  const titles = [...new Set(works.flatMap((w) => [w.title || w.name, w.original_title || w.original_name]).filter(Boolean))]
  return Response.json({ name: hit.name, directing, titles }, { headers: { 'cache-control': 'public, max-age=86400' } })
}

// Busca por frase ("comedia anos 90") e "parecidos com este" via Workers AI: o modelo so devolve nomes de titulos,
// e o app procura esses nomes no proprio catalogo (cada amigo tem o seu). Plano gratis = 10 mil neurons/dia; cada
// pergunta gasta ~25, e a resposta fica uma semana no cache da Cloudflare (a mesma frase nao gasta de novo). Passou
// do limite, sem binding ou qualquer erro: 204 e o app fica so com a busca normal.
const AI_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct'
async function aiSuggest(request, url, env, ctx) {
  const none = (why) => new Response(null, { status: 204, headers: { 'x-ia': why } })
  const q = (url.searchParams.get('q') || '').trim().slice(0, 120)
  const like = (url.searchParams.get('like') || '').trim().slice(0, 120)
  const tv = url.searchParams.get('kind') === 'tv'
  if (!q && !like) return none('vazio')
  if (!env.AI) return none('sem-ai')
  const cacheKey = new Request(`https://ia.cache/v1?${new URLSearchParams({ q, like, tv: String(tv) })}`)
  const cache = globalThis.caches?.default
  const hit = cache && (await cache.match(cacheKey))
  if (hit) return hit

  const ask = like
    ? `Liste 15 ${tv ? 'séries' : 'filmes'} parecidos com ${tv ? 'a série' : 'o filme'} "${like}" (sem incluir ${tv ? 'ela' : 'ele'}).`
    : `Liste 15 filmes ou séries que combinam com esta busca: "${q}".`
  let text = ''
  try {
    const out = await env.AI.run(AI_MODEL, {
      messages: [
        {
          role: 'system',
          content:
            'Você ajuda a achar filmes e séries num catálogo brasileiro. Responda SÓ com um array JSON de objetos ' +
            '{"br": título usado no Brasil, "original": título original}. Só títulos que existem de verdade, sem comentários.',
        },
        { role: 'user', content: ask },
      ],
      max_tokens: 400,
    })
    text = typeof out?.response === 'string' ? out.response : out?.choices?.[0]?.message?.content || ''
  } catch {
    return none('erro-ai') // inclui o limite diario do plano gratis
  }
  let list = []
  try {
    list = JSON.parse(text.match(/\[[\s\S]*\]/)?.[0] || '[]')
  } catch {
    return none('json')
  }
  const titles = [
    ...new Set(
      (Array.isArray(list) ? list : [])
        .flatMap((t) => [t?.br, t?.original])
        .filter((t) => typeof t === 'string' && t.trim())
        .map((t) => t.trim().slice(0, 120)),
    ),
  ].slice(0, 40)
  if (titles.length === 0) return none('sem-titulos')
  const res = Response.json({ titles }, { headers: { 'cache-control': 'public, max-age=604800' } })
  if (cache) ctx?.waitUntil?.(cache.put(cacheKey, res.clone()))
  return res
}

export { SalaJunto } from './junto.js'

// Sinopse traduzida pela IA quando nem o provedor nem o TMDB tem uma em portugues (~20 neurons). So a pagina de
// detalhe pede, e a traducao fica 30 dias no KV. Sem token, sem IA, sem texto em ingles ou erro: 204.
async function synopsis(url, env) {
  const none = (why) => new Response(null, { status: 204, headers: { 'x-ia': why } })
  const title = (url.searchParams.get('title') || '').trim().slice(0, 200)
  const year = url.searchParams.get('year') || ''
  const tv = url.searchParams.get('kind') === 'tv'
  if (!title) return none('vazio')
  if (!env.TMDB_TOKEN) return none('no-token')
  if (!env.AI) return none('sem-ai')
  const cacheKey = `sinopse:v1:${tv ? 'tv' : 'movie'}:${title.toLowerCase()}:${year}`
  const answer = (body) => Response.json(body, { headers: { 'cache-control': 'public, max-age=86400' } })
  const saved = await notasGet(env, cacheKey)
  if (saved) return answer(saved)
  const headers = { authorization: `Bearer ${String(env.TMDB_TOKEN).trim()}`, accept: 'application/json' }
  const get = (path, params) => fetch(`https://api.themoviedb.org/3${path}?${new URLSearchParams(params)}`, { headers })
  const yearParam = /^\d{4}$/.test(year) ? { [tv ? 'first_air_date_year' : 'year']: year } : {}
  const search = await get(tv ? '/search/tv' : '/search/movie', { query: title, language: 'pt-BR', ...yearParam })
  const hit = search.ok ? (await search.json()).results?.[0] : null
  if (!hit) return none('no-match')
  const en = await get(tv ? `/tv/${hit.id}` : `/movie/${hit.id}`, { language: 'en-US' })
  const text = en.ok ? (await en.json()).overview : ''
  if (!text) return none('sem-texto')
  const overview = await translate(text, env)
  if (!overview) return none('erro-ai')
  const body = { overview }
  await notasPut(env, cacheKey, body)
  return answer(body)
}

async function translate(text, env) {
  try {
    const out = await env.AI.run(AI_MODEL, {
      messages: [
        { role: 'system', content: 'Traduza o texto para português do Brasil. Responda só com a tradução, sem comentários.' },
        { role: 'user', content: text.slice(0, 1500) },
      ],
      max_tokens: 500,
    })
    const t = (typeof out?.response === 'string' ? out.response : out?.choices?.[0]?.message?.content || '').trim()
    return t || null
  } catch {
    return null
  }
}

// "Resumo ate aqui": a IA resume as sinopses do TMDB dos episodios ANTES do que a pessoa vai ver (sem spoiler do
// resto). So os ultimos 30, para caber no plano gratis (~80 neurons por resumo); fica 30 dias no KV. Sem token, sem
// IA, sem serie ou erro: 204 e o botao some.
async function recap(url, env) {
  const none = (why) => new Response(null, { status: 204, headers: { 'x-ia': why } })
  const title = (url.searchParams.get('title') || '').trim().slice(0, 200)
  const year = url.searchParams.get('year') || ''
  const season = Number(url.searchParams.get('season'))
  const episode = Number(url.searchParams.get('episode'))
  if (!title || !(season >= 1) || !(episode >= 1)) return none('vazio')
  if (!env.TMDB_TOKEN) return none('no-token')
  if (!env.AI) return none('sem-ai')
  const cacheKey = `resumo:v1:${title.toLowerCase()}:${year}:${season}x${episode}`
  const answer = (body) => Response.json(body, { headers: { 'cache-control': 'public, max-age=86400' } })
  const saved = await notasGet(env, cacheKey)
  if (saved) return answer(saved)
  const headers = { authorization: `Bearer ${String(env.TMDB_TOKEN).trim()}`, accept: 'application/json' }
  const get = (path, params) => fetch(`https://api.themoviedb.org/3${path}?${new URLSearchParams(params)}`, { headers })
  const search = await get('/search/tv', { query: title, language: 'pt-BR', ...(/^\d{4}$/.test(year) ? { first_air_date_year: year } : {}) })
  const hit = search.ok ? (await search.json()).results?.[0] : null
  if (!hit) return none('no-match')
  // Em ingles porque o TMDB quase nunca tem a sinopse de episodio em portugues; o resumo sai em portugues.
  const before = []
  for (let s = season; s >= 1 && before.length < 30 && season - s < 4; s--) {
    const res = await get(`/tv/${hit.id}/season/${s}`, { language: 'en-US' })
    if (!res.ok) continue
    const eps = ((await res.json()).episodes || []).filter((e) => e.overview && (s < season || e.episode_number < episode))
    before.unshift(...eps.map((e) => `T${s}E${e.episode_number}: ${e.overview.slice(0, 400)}`))
  }
  const lines = before.slice(-30)
  if (lines.length === 0) return none('sem-sinopses')
  let text = ''
  try {
    const out = await env.AI.run(AI_MODEL, {
      messages: [
        {
          role: 'system',
          content:
            'Você escreve o "anteriormente" de uma série em português do Brasil. Use SÓ as sinopses recebidas, sem inventar ' +
            'nada e sem falar do que vem depois. Até 6 frases curtas, em texto corrido, sem títulos nem listas.',
        },
        { role: 'user', content: `Série: ${title}\n\n${lines.join('\n')}` },
      ],
      max_tokens: 400,
    })
    text = (typeof out?.response === 'string' ? out.response : out?.choices?.[0]?.message?.content || '').trim()
  } catch {
    return none('erro-ai')
  }
  if (!text) return none('vazio-ai')
  const body = { summary: text.slice(0, 1500) }
  await notasPut(env, cacheKey, body)
  return answer(body)
}

export default {
  async fetch(request, env, ctx) {
    relayUrl = String(env.RELAY_URL || '').replace(/\/+$/, '')
    const url = new URL(request.url)
    // CF-Connecting-IP is set by Cloudflare's edge itself, not forwardable by a client — safe to trust.
    const ip = request.headers.get('cf-connecting-ip') || 'unknown'

    if (url.pathname === '/api/log-error' && request.method === 'POST') {
      // Errors can legitimately come in bursts (one crash often triggers several related ones) — capped
      // low enough to still block someone trying to use this as a flood/spam vector.
      if (isRateLimited(ip, 'log-error', 20, 10_000)) return withSecurityHeaders(new Response(null, { status: 429 }))
      return withSecurityHeaders(await logError(request))
    }
    if (url.pathname === '/api/feedback' && request.method === 'POST') {
      if (isRateLimited(ip, 'feedback', 5, 60_000)) return withSecurityHeaders(new Response(null, { status: 429 }))
      return withSecurityHeaders(await feedback(request, env))
    }
    if (url.pathname === '/api/sync' && (request.method === 'GET' || request.method === 'PUT')) {
      if (isRateLimited(ip, 'sync', 30, 10_000)) return withSecurityHeaders(new Response(null, { status: 429 }))
      return withSecurityHeaders(await sync(request, env))
    }
    if (url.pathname === '/api/telas' && (request.method === 'GET' || request.method === 'POST')) {
      if (isRateLimited(ip, 'telas', 60, 10_000)) return withSecurityHeaders(new Response(null, { status: 429 }))
      if (!env.SYNC) return withSecurityHeaders(new Response('storage not configured', { status: 503 }))
      return withSecurityHeaders(await telas(request, telasStores.get(env.SYNC) ?? telasStores.set(env.SYNC, telasStore(env.SYNC)).get(env.SYNC)))
    }
    if (url.pathname === '/api/grupo' && (request.method === 'GET' || request.method === 'POST')) {
      // Apertado de proposito: e o unico lugar onde alguem poderia tentar adivinhar o codigo.
      if (request.method === 'POST' && isRateLimited(ip, 'grupo', 10, 60_000)) return withSecurityHeaders(new Response(null, { status: 429 }))
      return withSecurityHeaders(await grupo(request, env))
    }
    if (url.pathname === '/api/parear' || url.pathname.startsWith('/api/parear/')) {
      // Criar, perguntar (a cada 3s) e buscar/confirmar com codigo: tres baldes, e o de achar o codigo e o mais apertado.
      const [bucket, limit] = request.method === 'POST' && url.pathname === '/api/parear' ? ['parear-novo', 10] : url.pathname.endsWith('/token') ? ['parear-token', 40] : ['parear-codigo', 15]
      if (isRateLimited(ip, bucket, limit, 60_000)) return withSecurityHeaders(new Response(null, { status: 429 }))
      if (!env.SYNC) return withSecurityHeaders(new Response('storage not configured', { status: 503 }))
      return withSecurityHeaders(await parear(request, url, (pareamentoStores.get(env.SYNC) ?? pareamentoStores.set(env.SYNC, d1Store(env.SYNC)).get(env.SYNC)), await noGrupo(request, env)))
    }
    const proxy = url.pathname === '/api/xtream' || url.pathname === '/api/relay-check' || url.pathname === '/api/session' || (url.pathname === '/api/stream' && !url.searchParams.get('s'))
    if (proxy && !(await noGrupo(request, env))) return withSecurityHeaders(foraDoGrupo())
    if (url.pathname === '/api/relay-check') {
      if (isRateLimited(ip, 'xtream', 300, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await relayCheck(url))
    }
    if (url.pathname === '/api/xtream') {
      // Catalog/EPG/login calls: normal browsing is a handful of these at a time, not a sustained burst.
      if (isRateLimited(ip, 'xtream', 300, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await xtream(request, url, ctx))
    }
    if (url.pathname === '/api/session' && request.method === 'POST') {
      if (isRateLimited(ip, 'xtream', 300, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await streamSession(request, env))
    }
    if (url.pathname === '/api/tmdb') {
      if (isRateLimited(ip, 'tmdb', 60, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await tmdb(url, env))
    }
    if (url.pathname === '/api/pessoa') {
      if (isRateLimited(ip, 'tmdb', 60, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await person(url, env))
    }
    if (url.pathname === '/api/saga') {
      if (isRateLimited(ip, 'tmdb', 60, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await saga(url, env))
    }
    if (url.pathname === '/api/em-alta') {
      if (isRateLimited(ip, 'tmdb', 60, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await trending(url, env))
    }
    if (url.pathname === '/api/generos') {
      if (isRateLimited(ip, 'tmdb', 60, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await generos(url, env))
    }
    if (url.pathname === '/api/streaming') {
      if (isRateLimited(ip, 'tmdb', 60, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await streaming(url, env))
    }
    if (url.pathname === '/api/sinopse') {
      if (isRateLimited(ip, 'ia', 10, 60_000)) return withSecurityHeaders(new Response(null, { status: 429 }))
      return withSecurityHeaders(await synopsis(url, env))
    }
    if (url.pathname === '/api/resumo') {
      if (isRateLimited(ip, 'ia', 10, 60_000)) return withSecurityHeaders(new Response(null, { status: 429 }))
      return withSecurityHeaders(await recap(url, env))
    }
    if (url.pathname === '/api/sugestoes') {
      // Cada pergunta nova gasta a cota diaria de IA de todo mundo: bem mais apertado que o TMDB.
      if (isRateLimited(ip, 'ia', 10, 60_000)) return withSecurityHeaders(new Response(null, { status: 429 }))
      return withSecurityHeaders(await aiSuggest(request, url, env, ctx))
    }
    if (url.pathname.startsWith('/api/junto/')) {
      if (isRateLimited(ip, 'junto', 20, 60_000)) return withSecurityHeaders(new Response(null, { status: 429 }))
      // Sem withSecurityHeaders: a resposta 101 do WebSocket nao pode ser recriada (o Response perderia o socket).
      const res = await junto(request, url, env)
      return res.status === 101 ? res : withSecurityHeaders(res)
    }
    if (url.pathname.startsWith('/api/moltv/')) {
      if (isRateLimited(ip, 'moltv', 60, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await molTv(url, env))
    }
    if (url.pathname === '/api/f1') {
      if (isRateLimited(ip, 'f1', 30, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await f1Next())
    }
    if (url.pathname === '/api/stream') {
      // Media/segments: generous — one viewer can easily fire off a dozen HLS segment/key/subtitle
      // requests within a few seconds, especially right after a channel switch or quality change.
      if (isRateLimited(ip, 'stream', 600, 10_000)) return withSecurityHeaders(new Response('rate limited', { status: 429 }))
      return withSecurityHeaders(await stream(request, url, env))
    }
    return withSecurityHeaders(await env.ASSETS.fetch(request), url.pathname)
  },
  // Cron de wrangler.jsonc: chama a vigia (.github/workflows/vigia.yml), porque o agendamento do GitHub atrasa horas.
  async scheduled(_event, env) {
    if (!env.VIGIA_TOKEN) return
    const r = await fetch('https://api.github.com/repos/chrissmol/pedreiraflix/actions/workflows/vigia.yml/dispatches', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.VIGIA_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'pedreiraflix-vigia' },
      body: JSON.stringify({ ref: 'main' }),
      signal: AbortSignal.timeout(20_000),
    })
    if (!r.ok) throw new Error(`vigia: GitHub respondeu ${r.status}`)
  },
}
