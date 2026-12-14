import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useXtream } from '../hooks/useXtream'
import { XtreamClient } from '../lib/xtream'
import ConfirmDialog from '../components/ConfirmDialog'
import { limparEAtualizar } from '../lib/cache'
import { isTv } from '../lib/device'
import { routeToStereo } from '../components/useVideoPlayerEffects'
import { canNativeGet } from '../lib/nativeHttp'
import { supportsNativeHls } from '../components/videoPlayerUtils'

// Diagnostico de conexao (menu da conta): roda as mesmas chamadas que o app faz e mostra o que ESTE aparelho recebe,
// linha por linha. Existe porque o app do Windows do Christian nao carregava canais nem baixava e nao havia como ver
// por que (09/10) — o resultado da tela da para mandar por print.
declare global {
  interface Window {
    __DIAG_GAP_MS__?: number
  }
}

interface Linha {
  nome: string
  ok: boolean
  detalhe: string
  origem: 'Player' | 'Provedor'
}

const resumo = (r: { status: number; type: string; ms: number; bytes: number; retryAfter?: string | null }) =>
  `HTTP ${r.status} · ${r.type.split(';')[0] || 'sem tipo'} · ${r.ms} ms · ${r.bytes} bytes${
    r.status === 429 ? ` · O PROVEDOR ESTÁ LIMITANDO OS PEDIDOS (muitos acessos)${r.retryAfter ? `, espere ${r.retryAfter}s` : ''}` : ''
  }`
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const pagina = (text: string, type: string) => /^\s*</.test(text) || type.includes('text/html')

export default function DiagnosticPage() {
  const client = useXtream()
  const [linhas, setLinhas] = useState<Linha[]>([])
  const [rodando, setRodando] = useState(false)
  const [limpar, setLimpar] = useState(false)
  const [limpando, setLimpando] = useState<string | null>(null)
  const [atual, setAtual] = useState('')
  const [copiado, setCopiado] = useState(false)
  const [abertos, setAbertos] = useState<Record<string, boolean>>({})

  async function rodar() {
    if (!(client instanceof XtreamClient)) {
      setLinhas([{ nome: 'Conta', ok: false, detalhe: 'O diagnóstico vale para contas usuário/senha (Xtream).', origem: 'Player' }])
      return
    }
    setRodando(true)
    setCopiado(false)
    const out: Linha[] = []
    const add = (l: Linha) => {
      out.push(l)
      setLinhas([...out])
    }
    // Espaca os pedidos ao provedor (1,3 s): este teste nao pode provocar o limite que esta tentando medir.
    let primeiro = true
    // origem = de quem e o problema se a linha falhar: 'Player' (nosso app/Worker) ou 'Provedor' (video, conta, telas).
    // Se o servidor do app nao responde, nada depois dele prova algo sobre o provedor: falha vira 'Player'.
    let appCaido = false
    const passo = async (nome: string, fn: () => Promise<{ ok: boolean; detalhe: string }>, aoProvedor = true, origem: Linha['origem'] = 'Provedor') => {
      if (aoProvedor) {
        if (!primeiro) await sleep(window.__DIAG_GAP_MS__ ?? 1300)
        primeiro = false
      }
      setAtual(nome)
      try {
        const r = await fn()
        if (origem === 'Player' && !r.ok) appCaido = true
        add({ nome, ...r, origem: appCaido ? 'Player' : origem })
      } catch (err) {
        // Pedido que nem chegou ao app (rede/Worker): nao e o provedor.
        add({ nome, ok: false, detalhe: `Sem resposta: ${err instanceof Error ? err.message : String(err)}`, origem: 'Player' })
      }
    }
    const json = (text: string) => {
      try {
        return JSON.parse(text)
      } catch {
        return null
      }
    }

    await passo(
      'Servidor do app',
      async () => {
        const res = await fetch('/api/xtream')
        const text = await res.text()
        return { ok: res.status === 400, detalhe: `HTTP ${res.status} · ${text.slice(0, 80)}` }
      },
      false,
      'Player',
    )
    let loginText = ''
    let loginStatus = 0
    await passo('Login no provedor', async () => {
      const r = await client.probe(null)
      loginText = r.text
      loginStatus = r.status
      const d = json(r.text)
      return { ok: r.status === 200 && !!d?.user_info, detalhe: `${resumo(r)}${r.status !== 200 && r.text ? ` · CORPO: ${r.text.replace(/\s+/g, ' ').slice(0, 120)}` : ''}` }
    })
    // Mesmo pedido feito pelo aparelho, sem o Worker (APK e app do Windows). Se este passar e o de cima der 403, o
    // provedor recusa o Worker da Cloudflare; se os dois derem 403, ele recusa tudo.
    if (canNativeGet()) {
      await passo('Login direto (sem o Worker)', async () => {
        const r = await client.probeDirect()
        return { ok: r.ok, detalhe: r.texto }
      })
    }
    // Se o login falhou com 403: o Worker repete o mesmo pedido com outros user agents. Todos 403 = o provedor barra o
    // IP do Worker (Cloudflare); so um passar = barra o user agent.
    if (loginStatus === 403) {
      await passo('Login pelo Worker com outros user agents', async () => {
        const r = await client.probeUserAgents()
        return { ok: r.algumPassa, detalhe: r.texto }
      }, false)
    }
    // O limite de telas do provedor: quando esta cheio ele recusa video (HTTP 403) e o app mostra "sua conta ja esta
    // tocando em outro aparelho" — mesmo sem ninguem assistindo, porque conexoes abandonadas contam por alguns
    // minutos (relato do Christian, 09/10: nenhum canal carregava e o download falhava).
    await passo('Telas em uso no provedor', async () => {
      const u = json(loginText)?.user_info
      if (!u) return { ok: false, detalhe: 'Sem os dados da conta (veja a linha acima).' }
      const ativas = Number(u.active_cons)
      const max = Number(u.max_connections)
      const cheio = Number.isFinite(ativas) && Number.isFinite(max) && max > 0 && ativas >= max
      const vence = u.exp_date && Number(u.exp_date) > 0 ? new Date(Number(u.exp_date) * 1000).toLocaleDateString('pt-BR') : 'sem data'
      return {
        ok: !cheio && String(u.status) === 'Active',
        detalhe: `${ativas} de ${max} telas em uso · conta ${u.status} · vence ${vence}${cheio ? ' · LIMITE CHEIO: o provedor recusa vídeo (HTTP 403) até uma conexão liberar. Feche o app em todos os aparelhos e espere alguns minutos.' : ''}`,
      }
    }, false)
    let canalCat: string | null = null
    let canalIds: number[] = []
    await passo('Categorias de canais', async () => {
      const r = await client.probe('get_live_categories')
      const d = json(r.text)
      if (Array.isArray(d) && d[0]) canalCat = String(d[0].category_id)
      return { ok: r.status === 200 && Array.isArray(d), detalhe: `${resumo(r)} · ${Array.isArray(d) ? `${d.length} categorias` : (r.status === 429 ? 'sem dados (limite do provedor)' : `PÁGINA: ${r.text.slice(0, 80)}`)}` }
    })
    if (canalCat) {
      await passo('Canais da primeira categoria', async () => {
        const r = await client.probe('get_live_streams', { category_id: canalCat! })
        const d = json(r.text)
        if (Array.isArray(d)) canalIds = d.slice(0, 3).map((c) => Number(c.stream_id))
        return { ok: r.status === 200 && Array.isArray(d), detalhe: `${resumo(r)} · ${Array.isArray(d) ? `${d.length} canais` : (r.status === 429 ? 'sem dados (limite do provedor)' : `PÁGINA: ${r.text.slice(0, 80)}`)}` }
      })
    }
    if (canalIds.length) {
      // O que o Christian viu em 09/10: canal que chega como aviso de bloqueio (lista fechada) ou recusado (403/404).
      // O provedor bloqueia canal por canal (Record bloqueado com Globo e Sportv ao vivo no mesmo minuto), entao um
      // canal so nao diz nada: testa ate 3 e so acusa erro se nenhum abrir (21/10: o 1o canal veio bloqueado).
      await passo('Início de um canal ao vivo (a lista do canal)', async () => {
        const res: { ok: boolean; detalhe: string }[] = []
        for (const [i, id] of canalIds.entries()) {
          if (i) await sleep(window.__DIAG_GAP_MS__ ?? 1300)
          try {
            const r = await client.probeLive(id)
            const onde = r.host ? ` · via ${r.host}` : ''
            if (r.status !== 200) {
              const motivo = r.status === 403 ? 'RECUSADO (telas cheias, bloqueio do provedor ou do Cloudflare)' : r.status === 404 ? 'NÃO ENCONTRADO' : 'ERRO'
              res.push({ ok: false, detalhe: `HTTP ${r.status} · ${motivo} · ${r.ms} ms · ${r.text.slice(0, 80)}` })
            } else if (r.closed || r.segments === 0) {
              res.push({ ok: false, detalhe: `HTTP 200 · BLOQUEADO: o provedor mandou um aviso no lugar do canal (${r.segments} trecho${r.segments === 1 ? '' : 's'}, lista fechada)${onde} · ${r.ms} ms` })
            } else {
              res.push({ ok: true, detalhe: `HTTP 200 · ao vivo · ${r.segments} trechos${onde} · ${r.ms} ms` })
            }
          } catch (err) {
            res.push({ ok: false, detalhe: `Sem resposta: ${err instanceof Error ? err.message : String(err)}` })
          }
        }
        const vivos = res.filter((r) => r.ok).length
        const lista = res.map((r, i) => `Canal ${i + 1}: ${r.detalhe}`).join(' | ')
        if (res.length === 1) return res[0]
        if (vivos === res.length) return { ok: true, detalhe: `${vivos} de ${res.length} canais ao vivo · ${lista}` }
        if (vivos) return { ok: true, detalhe: `${vivos} de ${res.length} canais ao vivo · os outros o provedor bloqueou só naquele canal (não é a conta nem o app) · ${lista}` }
        return { ok: false, detalhe: `Nenhum dos ${res.length} canais abriu · ${lista}` }
      })
    }
    let vodCat: string | null = null
    await passo('Categorias de filmes', async () => {
      const r = await client.probe('get_vod_categories')
      const d = json(r.text)
      if (Array.isArray(d) && d[0]) vodCat = String(d[0].category_id)
      return { ok: r.status === 200 && Array.isArray(d), detalhe: `${resumo(r)} · ${Array.isArray(d) ? `${d.length} categorias` : (r.status === 429 ? 'sem dados (limite do provedor)' : `PÁGINA: ${r.text.slice(0, 80)}`)}` }
    })
    if (vodCat) {
      let filme: { id: number; ext: string } | null = null
      await passo('Filmes da primeira categoria', async () => {
        const r = await client.probe('get_vod_streams', { category_id: vodCat! })
        const d = json(r.text)
        if (Array.isArray(d) && d[0]) filme = { id: Number(d[0].stream_id), ext: String(d[0].container_extension || 'mp4') }
        return { ok: r.status === 200 && Array.isArray(d), detalhe: `${resumo(r)} · ${Array.isArray(d) ? `${d.length} filmes` : (r.status === 429 ? 'sem dados (limite do provedor)' : `PÁGINA: ${r.text.slice(0, 80)}`)}` }
      })
      if (filme) {
        const f = filme as { id: number; ext: string }
        await passo('Início de um filme (o pedido do download)', async () => {
          const r = await client.probeStream('movie', f.id, f.ext)
          const video = (r.status === 206 || r.status === 200) && !pagina(r.text, r.type)
          return { ok: video, detalhe: `HTTP ${r.status} · ${r.type.split(';')[0] || 'sem tipo'} · ${r.range ? `${r.range} · ` : ''}${r.ms} ms · ${r.bytes} bytes${video ? '' : ` · NÃO É VÍDEO: ${r.text.slice(0, 80)}`}` }
        })
        // Canais do audio que o painel informa (ex.: ac3 6 canais = 5.1, a voz fica no canal central).
        await passo('Áudio de um filme', async () => {
          const r = await client.probe('get_vod_info', { vod_id: String(f.id) })
          const a = json(r.text)?.info?.audio as { codec_name?: string; channels?: number; channel_layout?: string } | undefined
          return { ok: r.status === 200, detalhe: a ? `${a.codec_name ?? '?'} · ${a.channels ?? '?'} canais${a.channel_layout ? ` (${a.channel_layout})` : ''}` : 'o provedor não informa' }
        })
      }
    }
    setAtual('')
    setRodando(false)
  }

  async function copiar() {
    const texto = ['Diagnóstico PedreiraFlix', navigator.userAgent, ...linhas.map((l) => `${l.ok ? 'OK' : 'ERRO'} · ${l.nome} · ${l.ok ? l.origem : `problema do ${l.origem === 'Player' ? 'player' : 'provedor'}`}\n  ${l.detalhe}`)].join('\n')
    try {
      await navigator.clipboard.writeText(texto)
      setCopiado(true)
    } catch {
      setCopiado(false)
    }
  }

  const falhas = linhas.filter((l) => !l.ok)
  const abrir = (l: Linha) => abertos[l.nome] ?? !l.ok

  return (
    <div className="min-h-full px-4 pb-16 pt-[calc(6rem+env(safe-area-inset-top))] sm:px-10">
      <h1 className="font-display text-headline-md text-white sm:text-headline-lg">{isTv ? 'Ajustes' : 'Diagnóstico de conexão'}</h1>
      <p className="mb-4 mt-2 max-w-2xl text-body-md text-on-surface-variant">
        Roda as mesmas chamadas que o app faz e mostra o que este aparelho recebe do servidor e do provedor. Se algo não
        carrega ou não baixa, rode e mande uma captura desta tela.
      </p>
      <div className="mb-4 flex flex-wrap gap-3">
        <button onClick={rodar} disabled={rodando} className="btn-primary">
          {rodando ? 'Testando…' : linhas.length ? 'Testar de novo' : 'Testar agora'}
        </button>
        {!rodando && linhas.length > 0 && (
          <button onClick={copiar} className="btn-secondary">
            {copiado ? 'Copiado ✓' : 'Copiar resultado'}
          </button>
        )}
        {/* TV: o "Limpar cache" saiu do menu da conta e mora aqui, em Ajustes (TopNav.tsx). */}
        {isTv && (
          <button onClick={() => setLimpar(true)} className="btn-secondary">
            Limpar cache
          </button>
        )}
      </div>
      {limpar && (
        <ConfirmDialog
          message={limpando ?? 'Limpar o catálogo salvo e o cache do app? Não apaga login, perfis, favoritos nem downloads. O app recarrega em seguida.'}
          confirmLabel="Limpar"
          onCancel={() => setLimpar(false)}
          onConfirm={async () => {
            await limparEAtualizar(setLimpando)
          }}
        />
      )}
      {rodando && (
        <p className="mb-3 max-w-3xl text-body-sm text-on-surface-variant" role="status">
          Testando {atual ? `“${atual}”` : '…'} · {linhas.length} {linhas.length === 1 ? 'passo feito' : 'passos feitos'}
        </p>
      )}
      {!rodando && linhas.length > 0 && <Veredito linhas={linhas} falhas={falhas} />}
      <ul className="mb-8 max-w-3xl divide-y divide-outline-soft overflow-hidden rounded-2xl border border-outline-soft bg-surface-low" aria-live="polite">
        {linhas.map((l) => (
          <li key={l.nome} className={`border-l-4 ${l.ok ? 'border-l-done' : 'border-l-live'}`}>
            <button
              type="button"
              aria-expanded={abrir(l)}
              onClick={() => setAbertos((a) => ({ ...a, [l.nome]: !abrir(l) }))}
              className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left"
            >
              <span className={`text-label-md ${l.ok ? 'text-done' : 'text-live'}`}>
                {l.ok ? '✓' : '✗'} {l.nome}
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <span
                  data-testid="origem"
                  className={l.ok ? 'text-label-badge text-on-surface-variant opacity-60' : 'rounded-full border border-live px-2 py-0.5 text-label-badge text-live'}
                >
                  {l.ok ? l.origem : `Problema do ${l.origem === 'Player' ? 'player' : 'provedor'}`}
                </span>
                <Seta aberto={abrir(l)} />
              </span>
            </button>
            <Colapsavel aberto={abrir(l)}>
              <p className="break-words px-4 pb-3 text-body-sm text-on-surface-variant">{l.detalhe}</p>
            </Colapsavel>
          </li>
        ))}
      </ul>
      <h2 className="mb-3 max-w-3xl font-display text-headline-sm text-white">Testes extras</h2>
      <TesteDeSom />
      <TesteDeSetas />
      <TesteAoVivo />
      <TesteTelas />
    </div>
  )
}

// Seta que gira e area que abre/fecha com animacao suave (grid 0fr -> 1fr: anima a altura sem medir). `invisible`
// fechado tira o conteudo do foco e dos leitores; o atraso so no fechar deixa a animacao terminar antes. O
// prefers-reduced-motion global (index.css) zera as duracoes.
function Seta({ aberto }: { aberto: boolean }) {
  return (
    <svg aria-hidden viewBox="0 0 20 20" className={`h-4 w-4 text-on-surface-variant transition-transform duration-200 ${aberto ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" strokeWidth="2">
      <path d="m5 8 5 5 5-5" />
    </svg>
  )
}

function Colapsavel({ aberto, children }: { aberto: boolean; children: ReactNode }) {
  return (
    <div className={`grid transition-[grid-template-rows] duration-200 ${aberto ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
      <div className={`min-h-0 overflow-hidden ${aberto ? '' : 'invisible delay-200'}`} style={aberto ? undefined : { transitionProperty: 'visibility' }}>
        {children}
      </div>
    </div>
  )
}

// Cartao dos testes extras: titulo + botao de acao numa linha so; a explicacao e o resultado ficam recolhidos.
function Cartao({ titulo, ajuda, acao, children, aberto, onToggle }: { titulo: string; ajuda: string; acao: ReactNode; children?: ReactNode; aberto: boolean; onToggle: () => void }) {
  return (
    <section className="mb-3 max-w-3xl rounded-2xl border border-outline-soft bg-surface-low">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        <button type="button" aria-expanded={aberto} onClick={onToggle} className="-my-1 flex min-w-0 flex-1 items-center gap-2 py-2 text-left">
          <h3 className="text-label-md text-white">{titulo}</h3>
          <Seta aberto={aberto} />
        </button>
        {acao}
      </div>
      <Colapsavel aberto={aberto}>
        <div className="px-4 pb-3">
          <p className="text-body-sm text-on-surface-variant">{ajuda}</p>
          {children}
        </div>
      </Colapsavel>
    </section>
  )
}

// Resposta direta no topo: o que deu, de quem e o problema e o que fazer, para nao ter que ler linha por linha.
function Veredito({ linhas, falhas }: { linhas: Linha[]; falhas: Linha[] }) {
  const doPlayer = falhas.filter((l) => l.origem === 'Player')
  const [titulo, texto, cor] = !falhas.length
    ? ['Tudo certo', `Os ${linhas.length} testes passaram: este aparelho fala bem com o servidor do app e com o provedor.`, 'border-done text-done']
    : doPlayer.length
      ? ['Problema no app ou na rede deste aparelho', 'O servidor do app não respondeu como deveria, então os testes do provedor não valem. Confira a internet do aparelho e rode de novo; se persistir, mande o resultado.', 'border-live text-live']
      : ['O app está bem, o problema é do provedor', `Falhou: ${falhas.map((l) => l.nome).join(', ')}. Isso vem do provedor (limite de telas, bloqueio ou instabilidade), não do app. Veja o motivo exato abaixo.`, 'border-live text-live']
  return (
    <section data-testid="veredito" className={`mb-3 max-w-3xl rounded-2xl border-2 bg-surface-low px-4 py-3 ${cor.split(' ')[0]}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 className={`font-display text-headline-sm ${cor.split(' ')[1]}`}>{titulo}</h2>
        <span className="text-label-badge text-on-surface-variant">{linhas.length - falhas.length} de {linhas.length} ok</span>
      </div>
      <p className="mt-1 text-body-sm text-on-surface-variant">{texto}</p>
    </section>
  )
}

// Teste de som 5.1: musica nos lados e voz so no canal central, como nos filmes. Se a voz some no "Normal" e
// volta no "Com mistura", o aparelho descarta o canal central e misturar no player resolve.
function TesteDeSom() {
  const [tocando, setTocando] = useState<HTMLAudioElement | null>(null)
  const [aviso, setAviso] = useState('')
  const [aberto, setAberto] = useState(false)
  async function tocar(codec: 'aac' | 'ac3', misturar: boolean) {
    tocando?.pause()
    // Elemento novo a cada toque: depois de ligado no Web Audio, o som dele nao volta para a saida normal.
    const el = new Audio(`/teste-som/voz-centro-5.1-${codec}.mp4`)
    setTocando(el)
    try {
      await el.play()
      setAviso(misturar && !(await routeToStereo(el)) ? 'A mistura não ligou neste aparelho.' : '')
    } catch {
      setAviso(`Este aparelho não toca ${codec.toUpperCase()}.`)
    }
  }
  return (
    <Cartao
      titulo="Teste de som (voz dos atores)"
      ajuda="Toca 8 segundos com música nos lados e uma voz só no canal central. Você ouve a voz em cada botão?"
      aberto={aberto}
      onToggle={() => setAberto(!aberto)}
      acao={null}
    >
      <div className="mt-3 flex flex-wrap gap-2">
        <button onClick={() => tocar('aac', false)} className="chip">AAC normal</button>
        <button onClick={() => tocar('aac', true)} className="chip">AAC com mistura</button>
        <button onClick={() => tocar('ac3', false)} className="chip">AC3 normal</button>
        <button onClick={() => tocar('ac3', true)} className="chip">AC3 com mistura</button>
      </div>
      {aviso && <p className="mt-2 text-body-sm text-live">{aviso}</p>}
    </Cartao>
  )
}

// Teste das setas: mostra a ultima tecla que chegou na pagina. Na TV Samsung o navegador tem um cursor na tela e as setas
// podem mexer so nele (a pagina nao recebe nada); aqui se ve se a seta chega e com que codigo.
function TesteDeSetas() {
  const [teclas, setTeclas] = useState<string[]>([])
  const [aberto, setAberto] = useState(false)
  useEffect(() => {
    const on = (e: KeyboardEvent) => setTeclas((t) => [`${e.key || '(vazio)'} · keyCode ${e.keyCode}`, ...t].slice(0, 4))
    window.addEventListener('keydown', on, true)
    return () => window.removeEventListener('keydown', on, true)
  }, [])
  return (
    <Cartao
      titulo="Teste das setas"
      ajuda="Aperte as setas e o OK do controle. Aparece aqui o que a página recebeu; vazio quer dizer que o navegador não entregou a tecla."
      aberto={aberto}
      onToggle={() => setAberto(!aberto)}
      acao={null}
    >
      <p className="mt-2 min-h-[4.5rem] text-body-sm text-white">{teclas.length ? teclas.map((t, i) => <span key={i} className="block">{t}</span>) : 'Nenhuma tecla recebida ainda.'}</p>
    </Cartao>
  )
}

const TESTE_VIVO_S = 40

// Teste do ao vivo: toca um canal por 40 s (mudo, na tela) do mesmo jeito que o player (HLS nativo no Safari, hls.js nos
// outros) e conta travadas, erros e o tempo dos pedidos ao provedor. Existe porque o ao vivo travava no iPhone (26/10)
// e sem esses numeros so se chuta a causa.
function TesteAoVivo() {
  const client = useXtream()
  const videoRef = useRef<HTMLVideoElement>(null)
  const [rodando, setRodando] = useState(false)
  const [relatorio, setRelatorio] = useState('')
  const [aberto, setAberto] = useState(false)

  async function testar() {
    const video = videoRef.current
    if (!video || !(client instanceof XtreamClient)) {
      setRelatorio('O teste vale para contas usuário/senha (Xtream).')
      setAberto(true)
      return
    }
    setRodando(true)
    setAberto(true)
    setRelatorio('Procurando um canal…')
    let hls: { destroy: () => void } | null = null
    try {
      const cat = (await client.getLiveCategories())[0]
      const canal = (await client.getLiveStreams(cat?.categoryId))[0]
      if (!canal) throw new Error('nenhum canal encontrado')
      const native = supportsNativeHls()
      const src = client.streamUrl('live', canal.streamId, 'm3u8')
      const t0 = performance.now()
      const eventos: string[] = []
      const log = (e: string) => eventos.push(`${((performance.now() - t0) / 1000).toFixed(1)}s ${e}`)
      let primeiro: number | null = null
      let esperas = 0
      let esperaDesde: number | null = null
      let esperaMs = 0
      const noAr: number[] = []
      const on = (nome: string, fn: () => void) => video.addEventListener(nome, fn)
      on('playing', () => {
        if (primeiro === null) primeiro = Math.round(performance.now() - t0)
        if (esperaDesde !== null) esperaMs += performance.now() - esperaDesde
        esperaDesde = null
        log('playing')
      })
      on('waiting', () => {
        esperas += 1
        esperaDesde ??= performance.now()
        log('waiting')
      })
      on('stalled', () => log('stalled'))
      on('error', () => log(`error code ${video.error?.code} ${video.error?.message ?? ''}`))
      video.muted = true
      performance.clearResourceTimings()
      if (native) {
        video.src = src
      } else {
        const { default: Hls } = await import('hls.js')
        const h = new Hls()
        hls = h
        h.on(Hls.Events.ERROR, (_e, d) => log(`hls ${d.details}${d.fatal ? ' FATAL' : ''}${d.response?.code ? ` HTTP ${d.response.code}` : ''}`))
        h.loadSource(src)
        h.attachMedia(video)
      }
      video.play().catch((e) => log(`play recusado: ${e instanceof Error ? e.name : e}`))
      const t1 = performance.now()
      let ult = 0
      for (let i = 0; i < TESTE_VIVO_S; i++) {
        await sleep(1000)
        const b = video.buffered
        noAr.push(b.length ? Math.max(0, b.end(b.length - 1) - video.currentTime) : 0)
        ult = video.currentTime
        setRelatorio(`Testando… ${i + 1}/${TESTE_VIVO_S} s`)
      }
      if (esperaDesde !== null) esperaMs += performance.now() - esperaDesde
      const rec = performance.getEntriesByType('resource').filter((r) => r.name.includes('/api/stream')) as PerformanceResourceTiming[]
      const lentos = rec.filter((r) => r.duration > 3000).length
      const falhas = rec.filter((r) => r.responseStatus >= 400).length
      const maior = Math.round(Math.max(0, ...rec.map((r) => r.duration)))
      const media = noAr.reduce((a, b) => a + b, 0) / (noAr.length || 1)
      setRelatorio(
        [
          `Canal ${canal.name} · ${native ? 'HLS nativo (Safari)' : 'hls.js'} · ${navigator.userAgent}`,
          `Começou a tocar em: ${primeiro === null ? 'NÃO COMEÇOU' : `${primeiro} ms`}`,
          `Tocou ${ult.toFixed(1)} s de ${Math.round((performance.now() - t1) / 1000)} s · travadas: ${esperas} · parado esperando: ${(esperaMs / 1000).toFixed(1)} s`,
          `Vídeo guardado à frente: média ${media.toFixed(1)} s · mínimo ${Math.min(...noAr).toFixed(1)} s`,
          `Pedidos ao servidor: ${rec.length} · com erro (4xx/5xx): ${falhas}${native ? ' (no Safari a página não vê pedido que falha: use as travadas acima)' : ''} · acima de 3 s: ${lentos} · o mais lento: ${maior} ms`,
          `Eventos: ${eventos.slice(0, 40).join(' | ') || 'nenhum'}`,
        ].join('\n'),
      )
    } catch (err) {
      setRelatorio(`Falhou: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      hls?.destroy()
      video.pause()
      video.removeAttribute('src')
      video.load()
      setRodando(false)
    }
  }

  // A caixa de video so aparece enquanto toca (escondida ela nao ocupa espaco; continua no DOM porque o teste precisa dela).
  return (
    <Cartao
      titulo="Teste de canal ao vivo"
      ajuda={`Toca um canal por ${TESTE_VIVO_S} segundos e conta travadas e erros. Rode no aparelho que está travando e mande a captura desta caixa.`}
      aberto={aberto}
      onToggle={() => setAberto(!aberto)}
      acao={
        <button onClick={testar} disabled={rodando} className="btn-primary">
          {rodando ? 'Testando…' : 'Testar canal ao vivo'}
        </button>
      }
    >
      <video ref={videoRef} muted playsInline className={rodando ? 'mt-3 aspect-video w-full max-w-sm rounded-lg bg-black' : 'hidden'} />
      {relatorio && <pre className="mt-3 whitespace-pre-wrap break-words text-body-sm text-on-surface-variant">{relatorio}</pre>}
    </Cartao>
  )
}

// Teste de telas: o provedor so mostra "telas em uso" no login, entao medimos ali. Linha do tempo: antes, durante (3 canais
// em sequencia, 6 s cada, do mesmo jeito que trocar de canal no player) e depois de soltar tudo (a cada 10 s por 90 s).
// Diz se o app solta a conexao ou se o provedor e que segura a tela por um tempo (28/10, 3 de 3 com 1 aparelho).
const TELAS_POLL_S = 90

type Ponto = { t: number; rotulo: string; ativas: number | null; max: number | null; fase: 'antes' | 'tocando' | 'soltos' }
const FASE = { antes: ['bg-on-surface-variant', 'Antes'], tocando: ['bg-brand-fill', 'Tocando'], soltos: ['bg-done', 'Soltos'] } as const

// Mini grafico: uma barra por medida (telas em uso / limite), colorida pela fase. Troca a lista longa de linhas.
function GraficoTelas({ pontos }: { pontos: Ponto[] }) {
  const teto = Math.max(1, ...pontos.map((p) => p.max ?? p.ativas ?? 0))
  return (
    <div className="mt-3" data-testid="grafico-telas">
      <div className="flex h-20 items-end gap-1" role="img" aria-label={`Telas em uso em ${pontos.length} medidas`}>
        {pontos.map((p, i) => (
          <div key={i} title={`${p.t} s · ${p.rotulo}: ${p.ativas ?? '?'} de ${p.max ?? '?'} telas`} className="flex h-full min-w-0 flex-1 items-end rounded-sm bg-surface-high/60">
            <div className={`w-full rounded-sm transition-[height] duration-300 ${p.ativas === null ? 'bg-live' : FASE[p.fase][0]}`} style={{ height: `${p.ativas === null ? 8 : Math.max(6, ((p.ativas ?? 0) / teto) * 100)}%` }} />
          </div>
        ))}
      </div>
      <p className="mt-1.5 flex flex-wrap gap-x-3 text-label-badge text-on-surface-variant">
        {(Object.keys(FASE) as (keyof typeof FASE)[]).map((f) => (
          <span key={f} className="inline-flex items-center gap-1">
            <span className={`h-2 w-2 rounded-full ${FASE[f][0]}`} />
            {FASE[f][1]}
          </span>
        ))}
        <span>· altura = telas em uso (topo = {teto})</span>
      </p>
    </div>
  )
}

function TesteTelas() {
  const client = useXtream()
  const videoRef = useRef<HTMLVideoElement>(null)
  const [rodando, setRodando] = useState(false)
  const [relatorio, setRelatorio] = useState('')
  const [pontos, setPontos] = useState<Ponto[]>([])
  const [aberto, setAberto] = useState(false)
  const [linhasAbertas, setLinhasAbertas] = useState(false)

  async function testar() {
    const video = videoRef.current
    setAberto(true)
    if (!video || !(client instanceof XtreamClient)) {
      setRelatorio('O teste vale para contas usuário/senha (Xtream).')
      return
    }
    setRodando(true)
    setPontos([])
    const t0 = performance.now()
    const linhas: string[] = []
    const lista: Ponto[] = []
    let fase: Ponto['fase'] = 'antes'
    const medir = async (rotulo: string) => {
      const t = Math.round((performance.now() - t0) / 1000)
      let ativas: number | null = null
      let max: number | null = null
      try {
        const u = JSON.parse((await client.probe(null)).text)?.user_info
        ativas = u?.active_cons != null ? Number(u.active_cons) : null
        max = u?.max_connections != null ? Number(u.max_connections) : null
        linhas.push(`${t} s · ${rotulo}: ${u?.active_cons ?? '?'} de ${u?.max_connections ?? '?'} telas`)
      } catch {
        linhas.push(`${t} s · ${rotulo}: sem resposta do provedor`)
      }
      lista.push({ t, rotulo, ativas, max, fase })
      setPontos([...lista])
      setRelatorio(linhas.join('\n'))
    }
    let hls: { destroy: () => void } | null = null
    try {
      await medir('antes')
      fase = 'tocando'
      const cat = (await client.getLiveCategories())[0]
      const canais = (await client.getLiveStreams(cat?.categoryId)).slice(0, 3)
      if (canais.length < 2) throw new Error('poucos canais para o teste')
      video.muted = true
      for (const canal of canais) {
        const src = client.streamUrl('live', canal.streamId, 'm3u8')
        if (supportsNativeHls()) {
          video.src = src
        } else {
          const { default: Hls } = await import('hls.js')
          const h = new Hls()
          hls = h
          h.loadSource(src)
          h.attachMedia(video)
        }
        video.play().catch(() => {})
        await sleep(6000)
        await medir(`tocando ${canal.name}`)
        hls?.destroy()
        hls = null
        video.pause()
        video.removeAttribute('src')
        video.load()
      }
      linhas.push('— canais soltos (mesmo código do player) —')
      fase = 'soltos'
      for (let i = 0; i < TELAS_POLL_S; i += 10) {
        await medir(`soltos há ${i} s`)
        await sleep(10_000)
      }
      linhas.push(navigator.userAgent)
      setRelatorio(linhas.join('\n'))
    } catch (err) {
      setRelatorio(`${linhas.join('\n')}\nFalhou: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      hls?.destroy()
      video.pause()
      video.removeAttribute('src')
      video.load()
      setRodando(false)
    }
  }

  return (
    <Cartao
      titulo="Teste de telas"
      ajuda={`Toca 3 canais em sequência, solta tudo e mostra quantas telas o provedor conta ao longo de ${TELAS_POLL_S} segundos. Feche o app nos outros aparelhos antes.`}
      aberto={aberto}
      onToggle={() => setAberto(!aberto)}
      acao={
        <button onClick={testar} disabled={rodando} className="btn-primary">
          {rodando ? 'Testando…' : 'Testar telas'}
        </button>
      }
    >
      <video ref={videoRef} muted playsInline className={rodando ? 'mt-3 aspect-video w-full max-w-sm rounded-lg bg-black' : 'hidden'} />
      {pontos.length > 0 && <GraficoTelas pontos={pontos} />}
      {relatorio && (
        <>
          {pontos.length > 0 && (
            <button type="button" aria-expanded={linhasAbertas} onClick={() => setLinhasAbertas(!linhasAbertas)} className="mt-2 inline-flex items-center gap-1 text-label-md text-on-surface-variant">
              Linhas da medição <Seta aberto={linhasAbertas} />
            </button>
          )}
          <Colapsavel aberto={pontos.length === 0 || linhasAbertas}>
            <pre className="mt-2 whitespace-pre-wrap break-words text-body-sm text-on-surface-variant">{relatorio}</pre>
          </Colapsavel>
        </>
      )}
    </Cartao>
  )
}
