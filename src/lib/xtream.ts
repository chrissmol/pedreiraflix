import type { ProviderClient } from './provider'
import { xtreamQueue } from './requestQueue.ts'
import type {
  Category,
  Episode,
  EpgProgram,
  LiveChannel,
  Movie,
  MovieDetails,
  SeriesDetails,
  SeriesItem,
  ServerInfo,
  UserInfo,
  XtreamCredentials,
} from '../types'

function decodeEpgText(value: string): string {
  try {
    return decodeURIComponent(escape(atob(value)))
  } catch {
    return value
  }
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string')
  if (typeof value === 'string' && value.trim()) return [value]
  return []
}

// Painel fora do padrao manda lista vazia como null/{} ou a lista como objeto { "0": {...} }: tudo vira array.
function asList<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw
  return raw && typeof raw === 'object' ? (Object.values(raw) as T[]) : []
}

// Many Xtream panels serve poster/thumbnail images over plain HTTP, or with a TLS certificate that
// doesn't match the image host (common on smaller/shadier providers). Loading them directly from the
// browser either gets silently upgraded-and-blocked as mixed content, or fails outright with
// ERR_CERT_COMMON_NAME_INVALID — and unlike video, there's no player error state to recover from; the
// poster is just permanently broken. Routing through our own proxy (already used for video/EPG) sidesteps
// both: the browser only ever talks to our own HTTPS origin, and the proxy fetches the original URL as-is.
export function proxyImage(url: string | null | undefined): string | null {
  if (!url) return null
  if (!/^https?:\/\//i.test(url)) return url // data:/blob:/relative — nothing to proxy
  // Alguns provedores mandam a capa do TMDB sem o nome do arquivo (".../t/p/w600_and_h900_bestv2"): sempre 404 no console.
  if (/^https?:\/\/image\.tmdb\.org\/t\/p\/[^/]+\/?$/i.test(url)) return null
  return `/api/stream?url=${encodeURIComponent(url)}`
}

/** Capa do TMDB no tamanho do cartao: o provedor manda 600x900 ou o arquivo original (178 KB e 1 MB numa capa medida; w342: 66 KB)
 * e a TV fraca decodificava dezenas delas por tela. Outros enderecos e tamanhos que ja sao pequenos ficam como vieram. */
export function posterSize(image: string, size: 'w342' | 'w500'): string {
  return image.replace(/(image\.tmdb\.org%2Ft%2Fp%2F)(?:original|w500|w600_and_h900_\w+|w780|w1280)(?=%2F)/i, `$1${size}`)
}

// Alguns provedores usam como "logo" do canal uma etiqueta de qualidade (".../SD.png", "FHD.png", "H265.png") hospedada
// no ibb.co, que recusa o nosso proxy (520/404). Eram dezenas de pedidos falhando a cada tela de canais, na mesma cota
// do proxy que leva os segmentos do video. Sem logo, o card mostra as iniciais do canal.
const QUALITY_BADGE = /\/(?:SD|HD|FHD|UHD|4K|H265|HEVC)\.(?:png|jpe?g|webp)(?:\?.*)?$/i
export function liveLogo(url: string | null | undefined): string | null {
  return url && QUALITY_BADGE.test(url) ? null : proxyImage(url)
}

// O que o app baixa em massa sozinho (listas de cada categoria e guia). Todo o resto — detalhes de filme e
// serie, login, listas de categorias — e alguem esperando na tela, e fura a fila (ver requestQueue.ts).
const RECUSA_MS = 10_000
const recusas = new Map<string, number>() // pedido -> ate quando nao repete
// Provedor barrou o Worker E o relay (x-diag "relay=403"): pausa todos os pedidos desse servidor, senao cada categoria repete as 5 tentativas (~25 pedidos seguidos, 27/12).
const BLOQUEIO_MS = 30_000
// APK/Windows: o provedor barra o IP do Worker/relay (datacenter), mas aceita o do aparelho. Tenta direto pelo HTTP nativo; se falhar, pausa 60 s e volta ao Worker.
const DIRETO_PAUSA_MS = 60_000
let diretoPausadoAte = 0
// O que a rota direta respondeu por ultimo (aparece no erro de login e no teste): o app do Windows mostrou 403 sem dizer se tentou o direto.
let diretoUltimo = 'nao tentado'
// Video direto (APK/Windows novos): conta -> inicio da URL que serve o video pelo aparelho. So entra depois que o
// login direto passou, ou seja, o provedor aceita o IP deste aparelho; sem isso o video continua pelo Worker.
const midiaDireta = new Map<string, string>()
const midiaTentou = new Map<string, number>() // conta -> quando tentou (repete so apos 60 s)
const midiaPronta = new Map<string, Promise<void>>()
// Contas em que o provedor ja aceitou este aparelho: ao reabrir/recarregar o app o video ja sai direto no primeiro pedido.
const ACEITAS = 'pf-direto-ok'
const lerAceitas = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(ACEITAS) || '[]')
  } catch {
    return []
  }
}
const gravarAceita = (key: string, ok: boolean) => {
  const resto = lerAceitas().filter((k) => k !== key)
  localStorage.setItem(ACEITAS, JSON.stringify(ok ? [...resto, key] : resto))
}
const bloqueios = new Map<string, number>()
const BACKGROUND_ACTIONS = new Set(['get_vod_streams', 'get_series', 'get_live_streams', 'get_short_epg', 'get_simple_data_table'])

// Codigo cifrado que substitui usuario e senha nas URLs de video (ver worker/streamSession.js). Guardado no
// aparelho, por conta, para a primeira URL ja sair sem a senha ao reabrir o app; renovado a cada login.
const SID_STORE = 'pf-stream-sid'
const sidKey = (c: XtreamCredentials) => `${c.baseUrl}|${c.username}`

function readSids(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(SID_STORE) || '{}')
  } catch {
    return {}
  }
}

function writeSid(c: XtreamCredentials, sid: string | null) {
  try {
    const all = readSids()
    if (sid) all[sidKey(c)] = sid
    else delete all[sidKey(c)]
    localStorage.setItem(SID_STORE, JSON.stringify(all))
  } catch {
    // Sem storage (aba privada): as URLs seguem no formato antigo, o video toca igual.
  }
}

export const NOT_AVAILABLE = 'Este título não está mais disponível no provedor.'

export class XtreamApiError extends Error {
  status?: number
  /** 'html': o provedor (ou o Cloudflare na frente dele) respondeu uma pagina em vez dos dados. */
  kind?: 'html'
  /** x-diag do Worker (tentativas/relay, sem usuario nem senha): aparece na tela de erro do 403 para o Chris poder mandar o print. */
  diag?: string
  /** Qual rota falhou e com que codigo ("direto: HTTP 403 · Worker: HTTP 403"), para a tela de erro nao acusar so o Worker. */
  rota?: string
  constructor(message: string, status?: number, kind?: 'html', diag?: string) {
    super(message)
    this.status = status
    this.kind = kind
    this.diag = diag
  }
}

export const GROUP_CODE_MSG = 'Este aparelho ainda não tem o código do grupo. Feche e abra o app de novo e digite o código.'

export class XtreamClient implements ProviderClient {
  private creds: XtreamCredentials

  constructor(creds: XtreamCredentials) {
    this.creds = creds
    void this.prepararMidiaDireta()
  }

  /** APK/Windows: liga o video direto (uma vez por conta) se o app tem o recurso e o provedor aceita este aparelho. */
  private prepararMidiaDireta(): Promise<void> {
    const key = sidKey(this.creds)
    if (midiaDireta.has(key) || typeof window === 'undefined') return midiaPronta.get(key) ?? Promise.resolve()
    if (Date.now() < (midiaTentou.get(key) ?? 0)) return midiaPronta.get(key) ?? Promise.resolve()
    midiaTentou.set(key, Date.now() + DIRETO_PAUSA_MS)
    const prefixoPronto = (async () => {
      try {
        const nativo = await import('./nativeHttp.ts')
        if (!nativo.canNativeGet()) return null
        const prefixo = await nativo.prepararMidiaDireta(this.creds.baseUrl)
        // Provedor que ja aceitou este aparelho: o video sai direto desde o primeiro pedido (a prova abaixo confirma).
        if (prefixo && lerAceitas().includes(key)) midiaDireta.set(key, prefixo)
        return prefixo
      } catch {
        return null // sem recurso nativo: o video segue pelo Worker
      }
    })()
    midiaPronta.set(key, prefixoPronto.then(() => undefined))
    void prefixoPronto.then(async (prefixo) => {
      if (!prefixo) return
      const ok = await this.probeDirect().then((r) => r.ok, () => false)
      if (ok) midiaDireta.set(key, prefixo)
      else midiaDireta.delete(key)
      gravarAceita(key, ok)
    })
    return midiaPronta.get(key)!
  }

  /** Espera (ate `ms`) o app nativo ficar pronto para o video direto; so a preparacao, sem esperar o provedor. */
  aguardarMidiaDireta(ms: number): Promise<void> {
    return Promise.race([this.prepararMidiaDireta(), new Promise<void>((ok) => setTimeout(ok, ms))])
  }

  /** Diagnostico: o login com a senha na URL, para o teste direto (sem o Worker) do APK e do app do Windows. */
  directLoginUrl() {
    const { baseUrl, username, password } = this.creds
    return `${baseUrl.replace(/\/+$/, '')}/player_api.php?${new URLSearchParams({ username, password })}`
  }

  /** Diagnostico: login direto pelo aparelho (APK/Windows), sem o Worker. Fora deles: sem resultado. */
  async probeDirect(chrome = false): Promise<{ ok: boolean; texto: string }> {
    const started = performance.now()
    try {
      // import tardio: so o diagnostico precisa do plugin do Capacitor (os testes unitarios carregam este arquivo no Node).
      const { nativeGet } = await import('./nativeHttp.ts')
      const r = await nativeGet(
        this.directLoginUrl(),
        // chrome: o mesmo pedido que o navegador faz (UA, Accept, idioma); sem isso so o UA "Mozilla/5.0" vai.
        chrome
          ? { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36', accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8', 'upgrade-insecure-requests': '1' }
          : { 'user-agent': 'Mozilla/5.0' },
      )
      if (!r) return { ok: false, texto: 'sem HTTP nativo' }
      let ok = false
      try {
        ok = r.status === 200 && !!JSON.parse(r.body)?.user_info
      } catch {
        // corpo que nao e JSON: ok continua false
      }
      const corpo = r.status !== 200 ? ` · CORPO: ${r.body.replace(/\s+/g, ' ').slice(0, 120)}` : ''
      return { ok, texto: `HTTP ${r.status} · ${r.type.split(';')[0] || 'sem tipo'} · ${Math.round(performance.now() - started)} ms · ${r.body.length} bytes${corpo}${r.headers ? ` · CABECALHOS: ${r.headers.slice(0, 300)}` : ''}` }
    } catch (err) {
      return { ok: false, texto: `falhou: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  /** Diagnostico (tela /diagnostico): uma chamada ao provedor SEM interpretar a resposta — status, tipo, tempo e o
   * comeco do corpo, para ver o que um aparelho de verdade recebe. */
  async probe(action: string | null, params: Record<string, string> = {}, ua?: string) {
    const query = new URLSearchParams({ base: this.creds.baseUrl, path: 'player_api.php', ...(action ? { action } : {}), ...params, ...(ua ? { ua } : {}) })
    const started = performance.now()
    const res = await fetch(`/api/xtream?${query.toString()}`, {
      headers: { 'x-xtream-username': this.creds.username, 'x-xtream-password': this.creds.password },
    })
    const text = await res.text()
    return { status: res.status, type: res.headers.get('content-type') || '', ms: Math.round(performance.now() - started), bytes: text.length, text, retryAfter: res.headers.get('retry-after'), diag: res.headers.get('x-diag') }
  }

  /** Login 403 pelo Worker: repete com outros user agents. Todos 403 = o provedor barra o IP do Worker; so um passar = barra o user agent. */
  async probeUserAgents(): Promise<{ texto: string; algumPassa: boolean }> {
    const r = await Promise.all(
      ['vlc', 'okhttp', 'chrome', 'vazio'].map(async (ua) => [ua, await this.probe(null, {}, ua).catch(() => ({ status: 0, text: '' }))] as const),
    )
    // Pagina simples (robots.txt) e corpo do 403: mostram se o bloqueio e do servidor inteiro e quem o devolve (nginx, Cloudflare...).
    const raiz = await this.probe(null, { path: 'robots.txt' }, 'chrome').catch(() => ({ status: 0 }))
    const extra = await Promise.all(['navegador', 'semcreds'].map(async (ua) => `${ua}: ${(await this.probe(null, {}, ua).catch(() => ({ status: 0 }))).status}`))
    const via = (r[0][1] as { diag?: string | null }).diag
    const corpo = r[0][1].text.replace(/\s+/g, ' ').slice(0, 80)
    return {
      texto: `${r.map(([ua, x]) => `${ua}: ${x.status}`).join(' · ')} · ${extra.join(' · ')} · robots.txt: ${raiz.status} · corpo: ${corpo || 'vazio'}${via ? ` · relay: ${via}` : ' · relay: nao usado'}`,
      algumPassa: r.some(([, x]) => x.status === 200),
    }
  }

  /** Diagnostico: os primeiros bytes do video (o mesmo pedido que o download faz). */
  async probeStream(kind: 'movie' | 'series', id: number | string, ext: string) {
    const started = performance.now()
    const res = await fetch(this.streamUrl(kind, id, ext), { headers: { range: 'bytes=0-1023' } })
    const buf = new Uint8Array(await res.arrayBuffer())
    return {
      status: res.status,
      type: res.headers.get('content-type') || '',
      range: res.headers.get('content-range') || '',
      ms: Math.round(performance.now() - started),
      bytes: buf.length,
      text: new TextDecoder().decode(buf.slice(0, 120)),
    }
  }

  /** Diagnostico: a lista de um canal ao vivo. Canal que o provedor bloqueia chega como lista "fechada" (1 trecho
   * + #EXT-X-ENDLIST, no lugar do canal) ou como recusa (HTTP 403/404, ex.: "error code: 1003" da Cloudflare). */
  async probeLive(id: number | string) {
    const started = performance.now()
    // Canal de evento fora do horario fica sem responder (10/10: 12-15 s+); o diagnostico nao pode travar nele.
    const signal = AbortSignal.timeout(15_000)
    let res = await fetch(this.streamUrl('live', id, 'm3u8'), { signal })
    let text = await res.text()
    // Lista mestra: segue para a primeira variante, que e a que diz se o canal esta vivo.
    if (res.ok && /#EXT-X-STREAM-INF/.test(text)) {
      const next = text.split('\n').find((l) => l.trim() && !l.startsWith('#'))
      if (next) {
        res = await fetch(next.trim(), { signal })
        text = await res.text()
      }
    }
    const media = text.split('\n').find((l) => l.trim() && !l.startsWith('#'))
    let host: string | null = null
    try {
      const u = media ? new URL(media.trim(), location.origin) : null
      host = u ? new URL(u.searchParams.get('url') || u.toString()).host : null
    } catch {
      // linha de trecho sem endereco legivel: so nao mostra o servidor
    }
    return {
      status: res.status,
      ms: Math.round(performance.now() - started),
      closed: /#EXT-X-ENDLIST/.test(text),
      segments: (text.match(/#EXTINF/g) || []).length,
      host,
      text: text.slice(0, 120),
    }
  }

  /** Resposta do catalogo: direto do aparelho (APK/Windows) quando o provedor aceita; senao pelo Worker. */
  private async fetchApi(query: URLSearchParams, params: Record<string, string>, action: string | null, headers: Record<string, string>): Promise<Response> {
    if (Date.now() >= diretoPausadoAte) {
      try {
        const { canNativeGet, nativeGet } = await import('./nativeHttp.ts')
        if (canNativeGet()) {
          const { baseUrl, username, password } = this.creds
          const url = `${baseUrl.replace(/\/+$/, '')}/player_api.php?${new URLSearchParams({ username, password, ...(action ? { action } : {}), ...params })}`
          const r = await nativeGet(url, { 'user-agent': 'Mozilla/5.0' })
          if (r && r.status === 200 && !/^\s*</.test(r.body)) {
            diretoUltimo = 'ok'
            return new Response(r.body, { status: 200, headers: { 'content-type': r.type || 'application/json' } })
          }
          diretoUltimo = r ? (r.status === 200 ? 'pagina HTML no lugar dos dados' : `HTTP ${r.status}`) : 'sem HTTP nativo'
          diretoPausadoAte = Date.now() + DIRETO_PAUSA_MS
        } else diretoUltimo = 'so no APK e no app do Windows'
      } catch (e) {
        // App sem o comando (instalador/APK antigo) cai aqui: a mensagem diz qual.
        diretoUltimo = `falhou (${String(e instanceof Error ? e.message : e).slice(0, 80)})`
        diretoPausadoAte = Date.now() + DIRETO_PAUSA_MS
      }
    } else diretoUltimo = `pausado 60 s (antes: ${diretoUltimo})`
    return fetch(`/api/xtream?${query.toString()}`, { headers })
  }

  private async call<T>(action: string | null, params: Record<string, string> = {}): Promise<T> {
    // Usuario e senha vao em cabecalhos, nao na URL: a URL aparece no console, na aba Rede e em logs.
    const query = new URLSearchParams({
      base: this.creds.baseUrl,
      path: 'player_api.php',
      ...(action ? { action } : {}),
      ...params,
    })
    // Recusa (403) recente do mesmo pedido: telas diferentes pedem a mesma categoria logo apos a falha; repetir so gasta a cota do provedor.
    if (action && (bloqueios.get(this.creds.baseUrl) ?? 0) > Date.now()) throw new XtreamApiError('Xtream request failed: 403', 403, undefined, 'relay=403')
    const recusaKey = action ? `${this.creds.baseUrl}|${this.creds.username}|${query.toString()}` : null
    if (recusaKey && (recusas.get(recusaKey) ?? 0) > Date.now()) throw new XtreamApiError('Xtream request failed: 403', 403)
    const headers = { 'x-xtream-username': this.creds.username, 'x-xtream-password': this.creds.password }
    const res = await xtreamQueue.schedule(
      () => this.fetchApi(query, params, action, headers),
      action && BACKGROUND_ACTIONS.has(action) ? 'background' : 'urgent',
      // A programacao dos canais e enfeite: com o provedor limitando, nem pede (cada pedido gasta a cota que faria
      // os canais carregarem — 10 429 seguidos so de programacao no console do Christian, 09/10).
      action === 'get_short_epg' ? () => (xtreamQueue.degraded ? new XtreamApiError('Programação em pausa: o provedor está limitando os pedidos', 429) : null) : undefined,
    )
    if (res.status === 429) {
      // The provider is telling us our current pacing is still too fast for its rate limiter — widen
      // the gap between every future request app-wide so subsequent categories back off automatically
      // instead of repeating the same mistake. Eases back toward the normal pace after a streak of
      // clean requests (see requestQueue.ts) rather than staying defensive for the rest of the session.
      const retryAfter = Number(res.headers.get('retry-after'))
      xtreamQueue.reportRateLimited(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined)
    } else {
      xtreamQueue.reportSuccess()
    }
    // 401 do nosso Worker ("codigo do grupo") nao e recusa do provedor: o login nao pode acusar o provedor por isso.
    if (res.status === 401 && (await res.clone().text()).includes('codigo do grupo')) throw new XtreamApiError(GROUP_CODE_MSG, 401)
    // Diagnostico do desvio pelo relay: o x-diag (tentativas, status do relay) sai no console, sem usuario nem senha.
    if (res.status === 403 && res.headers.get('x-diag')?.includes('relay=403')) bloqueios.set(this.creds.baseUrl, Date.now() + BLOQUEIO_MS)
    if (res.status === 403 && recusaKey) recusas.set(recusaKey, Date.now() + RECUSA_MS)
    if (res.status === 403) console.warn('[xtream 403]', action ?? 'login', params.category_id ?? '', res.headers.get('x-diag') ?? 'sem x-diag')
    if (!res.ok) {
      const e = new XtreamApiError(`Xtream request failed: ${res.status}`, res.status, undefined, res.headers.get('x-diag')?.slice(0, 160) || undefined)
      e.rota = `direto: ${diretoUltimo} · Worker: HTTP ${res.status}`
      throw e
    }
    const text = await res.text()
    // Bloqueio/erro do provedor ou do Cloudflare dele vem como pagina com status 200: sem isto o app falhava em
    // silencio e a tela ficava vazia (app do Windows do Christian, 09/10).
    if (/^\s*</.test(text)) throw new XtreamApiError('O provedor respondeu uma página em vez dos dados', res.status, 'html')
    const data = JSON.parse(text)
    if (data && typeof data === 'object' && 'user_info' in data) {
      const info = (data as { user_info?: { auth?: number } }).user_info
      if (info && Number(info.auth) === 0) throw new XtreamApiError('Credenciais inválidas')
    }
    return data as T
  }

  async login(): Promise<{ user: UserInfo; server: ServerInfo }> {
    const data = await this.call<{
      user_info: {
        username: string
        status: string
        exp_date: string | null
        is_trial: string
        active_cons: string
        max_connections: string
        // Numero na maioria dos paineis, texto ("1") em alguns.
        auth: number | string
      }
      server_info?: { url: string; server_protocol?: string; server_name?: string; timezone: string }
    }>(null)

    if (!data.user_info || Number(data.user_info.auth) !== 1) {
      throw new XtreamApiError('Credenciais inválidas ou servidor indisponível')
    }
    await this.refreshStreamSession()

    return {
      user: {
        username: data.user_info.username,
        status: data.user_info.status,
        expDate: data.user_info.exp_date,
        isTrial: data.user_info.is_trial === '1',
        activeConnections: data.user_info.active_cons,
        maxConnections: data.user_info.max_connections,
      },
      // Sem server_info (painel que nao manda) o login seguia ate aqui e quebrava.
      server: {
        url: data.server_info?.url ?? '',
        serverName: data.server_info?.server_name || data.server_info?.url || '',
        timezone: data.server_info?.timezone ?? '',
      },
    }
  }

  async getLiveCategories(): Promise<Category[]> {
    const raw = await this.call<{ category_id: string; category_name: string }[]>('get_live_categories')
    return asList<typeof raw[number]>(raw).map((c) => ({ categoryId: String(c.category_id), categoryName: c.category_name }))
  }

  async getVodCategories(): Promise<Category[]> {
    const raw = await this.call<{ category_id: string; category_name: string }[]>('get_vod_categories')
    return asList<typeof raw[number]>(raw).map((c) => ({ categoryId: String(c.category_id), categoryName: c.category_name }))
  }

  async getSeriesCategories(): Promise<Category[]> {
    const raw = await this.call<{ category_id: string; category_name: string }[]>('get_series_categories')
    return asList<typeof raw[number]>(raw).map((c) => ({ categoryId: String(c.category_id), categoryName: c.category_name }))
  }

  async getLiveStreams(categoryId?: string): Promise<LiveChannel[]> {
    const raw = await this.call<
      {
        stream_id: number
        name: string
        stream_icon: string | null
        category_id: string
        epg_channel_id: string | null
        tv_archive?: number | string
        tv_archive_duration?: number | string
        num?: number | string
      }[]
    >('get_live_streams', categoryId ? { category_id: categoryId } : {})
    return asList<typeof raw[number]>(raw).map((s) => ({
      kind: 'live',
      streamId: Number(s.stream_id),
      name: s.name,
      streamIcon: liveLogo(s.stream_icon),
      categoryId: String(s.category_id),
      epgChannelId: s.epg_channel_id,
      hasArchive: Number(s.tv_archive) === 1,
      archiveDurationHours: Number(s.tv_archive_duration) || 0,
      num: Number(s.num) || undefined,
    }))
  }

  async getVodStreams(categoryId?: string): Promise<Movie[]> {
    const raw = await this.call<
      {
        stream_id: number
        name: string
        stream_icon: string | null
        category_id: string
        rating: string | null
        added: string | null
        container_extension: string
        year?: string | null
        genre?: string | null
        tmdb_id?: string | number | null
      }[]
    >('get_vod_streams', categoryId ? { category_id: categoryId } : {})
    return asList<typeof raw[number]>(raw).map((s) => ({
      kind: 'movie',
      streamId: Number(s.stream_id),
      name: s.name,
      streamIcon: proxyImage(s.stream_icon),
      categoryId: String(s.category_id),
      rating: s.rating,
      added: s.added,
      containerExtension: s.container_extension || 'mp4',
      year: s.year,
      genre: s.genre,
      tmdbId: Number(s.tmdb_id) || null,
    }))
  }

  async getVodInfo(vodId: number): Promise<MovieDetails> {
    const data = await this.call<{
      info: {
        name: string
        plot: string | null
        cast: string | null
        director: string | null
        genre: string | null
        releasedate: string | null
        duration: string | null
        rating: string | null
        cover_big?: string | null
        movie_image?: string | null
        backdrop_path?: string[] | string | null
      }
      movie_data: { stream_id: number; category_id: string; container_extension: string }
    }>('get_vod_info', { vod_id: String(vodId) })
    // Filme que o provedor tirou do ar: ele responde "[]" (ou info vazio) em vez de um erro.
    if (!data.info?.name || !data.movie_data) throw new XtreamApiError(NOT_AVAILABLE, 404)

    return {
      kind: 'movie',
      streamId: data.movie_data.stream_id,
      name: data.info.name,
      streamIcon: proxyImage(data.info.movie_image || data.info.cover_big),
      // Painel que manda numero aqui e texto na lista de categorias: sem o String o bloqueio infantil nunca achava a categoria.
      categoryId: String(data.movie_data.category_id ?? ''),
      rating: data.info.rating,
      added: null,
      containerExtension: data.movie_data.container_extension || 'mp4',
      plot: data.info.plot,
      cast: data.info.cast,
      director: data.info.director,
      genre: data.info.genre,
      releaseDate: data.info.releasedate,
      duration: data.info.duration,
      backdropPath: toStringArray(data.info.backdrop_path).map((u) => proxyImage(u)!),
    }
  }

  async getSeries(categoryId?: string): Promise<SeriesItem[]> {
    const raw = await this.call<
      {
        series_id: number
        name: string
        cover: string | null
        category_id: string
        rating: string | null
        plot: string | null
        genre: string | null
        releaseDate: string | null
        release_date?: string | null
        backdrop_path?: string[] | string | null
        cast: string | null
        director: string | null
        last_modified?: string | null
        tmdb?: string | number | null
        tmdb_id?: string | number | null
      }[]
    >('get_series', categoryId ? { category_id: categoryId } : {})
    return asList<typeof raw[number]>(raw).map((s) => ({
      kind: 'series',
      seriesId: Number(s.series_id),
      name: s.name,
      cover: proxyImage(s.cover),
      categoryId: String(s.category_id),
      rating: s.rating,
      plot: s.plot,
      genre: s.genre,
      releaseDate: s.release_date || s.releaseDate || null,
      backdropPath: toStringArray(s.backdrop_path).map((u) => proxyImage(u)!),
      cast: s.cast,
      director: s.director,
      added: s.last_modified,
      tmdbId: Number(s.tmdb ?? s.tmdb_id) || null,
    }))
  }

  async getSeriesInfo(seriesId: number): Promise<SeriesDetails> {
    const data = await this.call<{
      info: {
        name: string
        cover: string | null
        plot: string | null
        cast: string | null
        director: string | null
        genre: string | null
        release_date: string | null
        rating: string | null
        category_id: string
        backdrop_path?: string[] | string | null
      }
      seasons?: { season_number: number; name: string; overview: string | null; cover: string | null }[]
      episodes: Record<
        string,
        {
          id: string
          episode_num: number
          title: string
          container_extension: string
          info?: { plot?: string | null; duration?: string | null; movie_image?: string | null }
        }[]
      >
    }>('get_series_info', { series_id: String(seriesId) })
    // Serie que o provedor tirou do ar: info vem vazio e a pagina quebrava ao renderizar o nome.
    if (!data.info?.name) throw new XtreamApiError(NOT_AVAILABLE, 404)

    const seasonMeta = new Map((data.seasons || []).map((s) => [s.season_number, s]))
    const seasons = Object.entries(data.episodes || {}).map(([seasonNumStr, episodes]) => {
      const seasonNumber = Number(seasonNumStr)
      const meta = seasonMeta.get(seasonNumber)
      const mappedEpisodes: Episode[] = asList<(typeof episodes)[number]>(episodes).map((e) => ({
        id: String(e.id),
        episodeNum: Number(e.episode_num),
        title: e.title,
        containerExtension: e.container_extension || 'mp4',
        plot: e.info?.plot || null,
        duration: e.info?.duration || null,
        season: seasonNumber,
        image: proxyImage(e.info?.movie_image),
      }))
      return {
        seasonNumber,
        name: meta?.name || `Temporada ${seasonNumber}`,
        overview: meta?.overview || null,
        cover: proxyImage(meta?.cover),
        episodes: mappedEpisodes.sort((a, b) => a.episodeNum - b.episodeNum),
      }
    })
    seasons.sort((a, b) => a.seasonNumber - b.seasonNumber)

    return {
      kind: 'series',
      seriesId,
      name: data.info.name,
      cover: proxyImage(data.info.cover),
      categoryId: String(data.info.category_id ?? ''),
      rating: data.info.rating,
      plot: data.info.plot,
      genre: data.info.genre,
      releaseDate: data.info.release_date,
      backdropPath: toStringArray(data.info.backdrop_path).map((u) => proxyImage(u)!),
      cast: data.info.cast,
      director: data.info.director,
      seasons,
    }
  }

  async getShortEpg(streamId: number, limit = 2): Promise<EpgProgram[]> {
    const data = await this.call<{
      epg_listings?: {
        id: string
        title: string
        description: string
        start: string
        end: string
      }[]
    }>('get_short_epg', { stream_id: String(streamId), limit: String(limit) })

    return (data.epg_listings || []).map((e) => ({
      id: e.id,
      title: decodeEpgText(e.title),
      description: decodeEpgText(e.description),
      start: e.start,
      end: e.end,
    }))
  }

  /** The channel's whole EPG "day" (~24h, sometimes including a few hours of past programs), used by the
   * grid guide and to know which past programs are catch-up-eligible. Heavier than getShortEpg, so the
   * guide only calls this for channels actually on screen, and it's cached like everything else. */
  async getFullEpg(streamId: number): Promise<EpgProgram[]> {
    const data = await this.call<{
      epg_listings?: {
        id: string
        title: string
        description: string
        start: string
        end: string
        start_timestamp?: string | number
        stop_timestamp?: string | number
        has_archive?: string | number
      }[]
    }>('get_simple_data_table', { stream_id: String(streamId) })

    return (data.epg_listings || []).map((e) => ({
      id: e.id,
      title: decodeEpgText(e.title),
      description: decodeEpgText(e.description),
      start: e.start,
      end: e.end,
      startTimestamp: e.start_timestamp != null ? Number(e.start_timestamp) : undefined,
      endTimestamp: e.stop_timestamp != null ? Number(e.stop_timestamp) : undefined,
      hasArchive: Number(e.has_archive) === 1,
    }))
  }

  /** Pede ao proxy o codigo cifrado das URLs de video. Falhar aqui nunca derruba o login: sem codigo, as
   * URLs so voltam ao formato antigo. 204 = o servidor ainda nao tem a chave (secret STREAM_KEY). */
  private async refreshStreamSession(): Promise<void> {
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ base: this.creds.baseUrl, username: this.creds.username, password: this.creds.password }),
      })
      if (res.status === 204) writeSid(this.creds, null)
      else if (res.ok) writeSid(this.creds, ((await res.json()) as { sid: string }).sid)
    } catch {
      // Offline ou proxy antigo: mantem o que ja havia.
    }
  }

  /** URL de video no proxy. `path` usa ~u/~p no lugar de usuario e senha (ex. /movie/~u/~p/1.mp4). */
  private mediaUrl(path: string, worker = false): string {
    const direto = worker ? undefined : midiaDireta.get(sidKey(this.creds))
    if (direto) return direto + encodeURIComponent(this.creds.baseUrl + path.replace('~u', this.creds.username).replace('~p', this.creds.password))
    const sid = readSids()[sidKey(this.creds)]
    if (sid) return `/api/stream?s=${sid}&p=${encodeURIComponent(path)}`
    const direct = this.creds.baseUrl + path.replace('~u', this.creds.username).replace('~p', this.creds.password)
    return `/api/stream?url=${encodeURIComponent(direct)}`
  }

  streamUrl(kind: 'live' | 'movie' | 'series', id: number | string, ext = 'm3u8'): string {
    const folder = kind === 'live' ? 'live' : kind === 'movie' ? 'movie' : 'series'
    return this.mediaUrl(`/${folder}/~u/~p/${id}.${ext}`)
  }

  /** Catch-up/rewind playback: `startUnixSeconds` is when the program began, `durationMinutes` how long to
   * play from there. Xtream's own oddly-specific timestamp format for this endpoint ("YYYY-MM-DD:HH-MM"). */
  timeshiftUrl(streamId: number, startUnixSeconds: number, durationMinutes: number): string {
    const d = new Date(startUnixSeconds * 1000)
    const pad = (n: number) => String(n).padStart(2, '0')
    const start = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}:${pad(d.getHours())}-${pad(d.getMinutes())}`
    return this.mediaUrl(`/timeshift/~u/~p/${Math.ceil(durationMinutes)}/${start}/${streamId}.m3u8`)
  }

  /** Same file as streamUrl, but asks the proxy to send it as a "Save As" download instead of an inline stream. */
  downloadUrl(kind: 'movie' | 'series', id: number | string, ext: string, filename: string): string {
    const folder = kind === 'movie' ? 'movie' : 'series'
    const safeName = `${filename}.${ext}`.replace(/[/\\]/g, '_')
    return `${this.mediaUrl(`/${folder}/~u/~p/${id}.${ext}`, true)}&download=1&filename=${encodeURIComponent(safeName)}`
  }
}
