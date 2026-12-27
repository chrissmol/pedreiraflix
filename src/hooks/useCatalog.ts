import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { cached, peek, preload } from '../lib/cache'
import { arrangeCategories } from '../lib/categoryPrefs'
import { useHideAdult } from './useHideAdult'
import { isAdultCategoryName } from '../lib/parentalControl'
import { mergeVersions } from '../lib/versions'
import type { ProviderClient } from '../lib/provider'
import { NOT_AVAILABLE, XtreamApiError } from '../lib/xtream'
import { useActiveProfile } from '../store/profiles'
import type { Category, LiveChannel, Movie, SeriesItem } from '../types'
import { useXtream } from './useXtream'

export interface CategoryGroup<T> {
  category: Category
  items: T[]
  loading: boolean
  error: string | null
  /** Fora da janela pedida (ver `window`): nada foi buscado, entra quando a tela rolar ate o fim ou procurar. */
  idle?: boolean
}

interface CategorizedCatalogState<T> {
  categories: Category[]
  groups: CategoryGroup<T>[]
  loading: boolean
  error: string | null
}

export type CatalogState<T> = CategorizedCatalogState<T> & {
  retry: () => void
  /** Ha categorias ainda nao buscadas. */
  hasMore: boolean
  /** Busca mais uma leva de categorias (rolagem). */
  loadMore: () => void
  /** Busca todas (uma busca por texto ou um filtro precisam do catalogo inteiro). */
  loadAll: () => void
}

/** Quantas categorias cada tela busca ao abrir; as outras so quando a tela precisa. Antes todas saiam ao abrir (dezenas de
 * pedidos por tipo) e o provedor recusa rajadas com 403. Quem ja esta guardado no aparelho aparece sem pedido nenhum. */
export const FIRST_CATEGORIES = 6
const MORE_CATEGORIES = 6

// As primeiras fileiras aparecem logo; depois disso cada atualizacao refaz genero e versoes de tudo que ja chegou, e na
// TV fraca uma a cada 250 ms ocupava o aparelho o carregamento inteiro (medido: 11 s de tela travada no Inicio).
const FLUSH_MS = 250
const FAST_FLUSHES = 2
const SLOW_FLUSH_MS = 1500

const LOADING = { categories: [], groups: [], loading: true, error: null }

// Lista do provedor -> a mesma lista com as versoes juntadas. O Inicio usa o catalogo em varios lugares ao mesmo tempo
// (fileiras, em alta, busca) e cada um juntava tudo de novo, a cada visita.
const merged = new WeakMap<object, unknown>()
function prepare<T>(kind: string, raw: T[]): T[] {
  // Canal com o mesmo nome pode ser um reserva: so filmes e series juntam versoes.
  if (kind === 'live') return raw
  if (!merged.has(raw)) merged.set(raw, mergeVersions(raw as Movie[]))
  return merged.get(raw) as T[]
}

/** O catalogo com o que ja esta na memoria (categoria que falta entra como "carregando"); null sem nada guardado. */
function fromMemory<T>(kind: string, hideAdult: boolean, hidden?: string[], order?: string[], all = peek<Category[]>(`${kind}:categories`)): CategorizedCatalogState<T> | null {
  if (!all) return null
  // Applied on every read (not cached), so toggling "Mostrar conteúdo adulto" takes effect immediately
  // without needing to refetch — the raw category list itself is never filtered in the cache.
  const categories = arrangeCategories(kind, hideAdult ? all.filter((c) => !isAdultCategoryName(c.categoryName)) : all, hidden, order)
  const groups = categories.map((category): CategoryGroup<T> => {
    const raw = peek<T[]>(`${kind}:items:${category.categoryId}`)
    return { category, items: raw ? prepare(kind, raw) : [], loading: !raw, error: null }
  })
  return { categories, groups, loading: false, error: null }
}

// Catalogo igual => mesma lista de grupos, tambem entre telas: o que se calcula dela (genero, streaming, busca) fica
// guardado por essa referencia e nao e refeito a cada visita.
const lastGroups = new Map<string, CategoryGroup<unknown>[]>()
function stableGroups<T>(kind: string, groups: CategoryGroup<T>[]): CategoryGroup<T>[] {
  const old = lastGroups.get(kind) as CategoryGroup<T>[] | undefined
  const same = old?.length === groups.length && old.every((o, i) => {
    const g = groups[i]
    return o.category === g.category && o.items === g.items && o.loading === g.loading && o.error === g.error
  })
  if (same) return old!
  // So o catalogo completo: as telas carregam em paralelo e a lista pela metade de uma tomava o lugar da pronta da outra.
  if (groups.every((g) => !g.loading)) lastGroups.set(kind, groups)
  return groups
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Pacing itself now happens in xtreamQueue (shared app-wide, with its own concurrency cap and gap), so
// this only needs to keep enough tasks in flight to feed that queue — no per-worker stagger needed on
// top of it, that would just be a second throttle stacked on the first.
async function runWithConcurrency<T>(tasks: (() => Promise<T>)[], limit: number, staggerMs = 0): Promise<void> {
  let cursor = 0
  async function worker() {
    while (cursor < tasks.length) {
      const index = cursor++
      await tasks[index]()
      if (cursor < tasks.length) await sleep(staggerMs)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker))
}

/** Turns a raw fetch/Xtream error ("Xtream request failed: 502", a TypeError from a dropped connection,
 * ...) into something a non-technical user can act on, instead of showing HTTP jargon on screen. Falls
 * back to a generic message rather than the raw one — the raw message is still in the console/error
 * object for debugging, it's just not what gets rendered. */
export function friendlyCatalogError(err: unknown): string {
  if (err instanceof XtreamApiError) {
    if (err.kind === 'html') return 'O provedor respondeu uma página em vez dos canais (bloqueio ou provedor fora do ar). Tente de novo em instantes.'
    if (err.message === NOT_AVAILABLE) return NOT_AVAILABLE
    if (err.status === 429) return 'O provedor está recebendo muitos pedidos agora. Espere alguns segundos e tente de novo.'
    if (err.status && err.status >= 500) return 'O provedor está instável no momento. Tente de novo em instantes.'
    if (err.status === 403 && err.diag?.includes('relay=403')) return 'O provedor está barrando o servidor do PedreiraFlix agora (não é a sua senha). Tente de novo em alguns minutos.'
    if (err.status === 401 || err.status === 403) return 'Sessão expirada ou sem permissão. Tente entrar de novo.'
  }
  return 'Não foi possível carregar. Confira sua internet e tente de novo.'
}

async function withRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (retries <= 0) throw err
    // 401/403: o servidor ja repetiu por conta propria (Worker -> relay, ate 5x); repetir aqui so multiplica os pedidos a conta.
    if (err instanceof XtreamApiError && (err.status === 401 || err.status === 403)) throw err
    // Back off longer on a 429 (rate limited) than on a generic failure,
    // since retrying immediately just gets rate limited again.
    const isRateLimited = err instanceof XtreamApiError && err.status === 429
    await sleep(isRateLimited ? 2500 : 700)
    return withRetry(fn, retries - 1)
  }
}

// Some Xtream panels return every item across every category in one giant
// unfiltered call, which for large catalogs can take 30s+ or time out
// entirely. Fetching per category is fast and lets rows render progressively
// instead of the whole page blocking on one huge request.
//
// `client` is a required effect dependency, not just a closure value: it
// starts out null on a fresh page load until the persisted session finishes
// rehydrating from localStorage, and if the effect doesn't re-run once it
// becomes available, the catalog gets stuck on "loading" forever.
function useCategorizedCatalog<T>(
  kind: string,
  client: ProviderClient | null,
  loadCategories: (client: ProviderClient) => Promise<Category[]>,
  loadItemsForCategory: (client: ProviderClient, categoryId: string) => Promise<T[]>,
  hideAdultCategories: boolean,
  hiddenCategories: string[] | undefined,
  categoryOrder: string[] | undefined,
  windowSize: number,
  include: string | null,
): CatalogState<T> {
  const [state, setState] = useState<CategorizedCatalogState<T>>(
    () => (client && fromMemory<T>(kind, hideAdultCategories, hiddenCategories, categoryOrder)) || LOADING,
  )
  const requestId = useRef(0)
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt((n) => n + 1), [])
  const [extra, setExtra] = useState(0)
  const loadMore = useCallback(() => setExtra((n) => n + MORE_CATEGORIES), [])
  const loadAll = useCallback(() => setExtra(Infinity), [])
  const want = windowSize + extra

  useEffect(() => {
    if (!client) return

    let cancelled = false
    const myRequest = ++requestId.current
    // oxlint-disable-next-line react/set-state-in-effect -- this effect starts a new provider/catalog request.
    setState(fromMemory<T>(kind, hideAdultCategories, hiddenCategories, categoryOrder) ?? LOADING)

    Promise.all([cached(`${kind}:categories`, () => withRetry(() => loadCategories(client))), preload(`${kind}:items:`)])
      .then(([allCategories]) => {
        if (cancelled || myRequest !== requestId.current) return
        const first = fromMemory<T>(kind, hideAdultCategories, hiddenCategories, categoryOrder, allCategories)!
        // Fora da janela e sem nada guardado: nao busca, fica parada (idle) e nao conta como "carregando".
        const wanted = new Set(first.categories.slice(0, want).map((c) => c.categoryId))
        if (include) wanted.add(include)
        const start = {
          ...first,
          groups: first.groups.map((g) => (g.loading && !wanted.has(g.category.categoryId) ? { ...g, loading: false, idle: true } : g)),
        }
        setState(start)
        const inMemory = new Map(start.groups.filter((g) => !g.loading).map((g) => [g.category.categoryId, g.items]))

        // Cada categoria que termina mudava o estado e refazia genero/versoes/filtros sobre TODOS os itens ja carregados
        // (custo = categorias x itens: 27 s de CPU parada em /filmes com 25 mil itens). As que terminam juntas entram
        // numa atualizacao so, no maximo a cada FLUSH_MS.
        const pending = new Map<string, Partial<CategoryGroup<T>>>()
        let timer: ReturnType<typeof setTimeout> | null = null
        let flushes = 0
        const flush = () => {
          timer = null
          flushes++
          if (cancelled || myRequest !== requestId.current || pending.size === 0) return
          const batch = new Map(pending)
          pending.clear()
          setState((s) => ({
            ...s,
            groups: s.groups.map((g) => (batch.has(g.category.categoryId) ? { ...g, ...batch.get(g.category.categoryId) } : g)),
          }))
        }
        const update = (id: string, patch: Partial<CategoryGroup<T>>) => {
          pending.set(id, patch)
          timer ??= setTimeout(flush, flushes < FAST_FLUSHES ? FLUSH_MS : SLOW_FLUSH_MS)
        }

        // Disjuntor: o provedor recusando (403) varias categorias seguidas sem nenhuma dar certo e bloqueio da conta/IP,
        // nao de uma categoria. Continuar pedindo as dezenas restantes so demora e piora; para e mostra o erro na hora.
        let okCount = 0
        let blockedStreak = 0
        let tripped: string | null = null
        const tasks = start.categories.filter((c) => wanted.has(c.categoryId)).map((category) => async () => {
          if (tripped) {
            update(category.categoryId, { loading: false, error: tripped })
            return
          }
          try {
            const raw = await cached(`${kind}:items:${category.categoryId}`, () =>
              withRetry(() => loadItemsForCategory(client, category.categoryId)),
            )
            okCount++
            blockedStreak = 0
            const items = prepare(kind, raw)
            if (cancelled || myRequest !== requestId.current) return
            if (inMemory.get(category.categoryId) !== items) update(category.categoryId, { items, loading: false })
          } catch (err) {
            if (cancelled || myRequest !== requestId.current) return
            const msg = friendlyCatalogError(err)
            update(category.categoryId, { loading: false, error: msg })
            // Recusa geral (o relay tambem tomou 403) para na hora; 403 solto precisa de 2 seguidos sem nenhuma categoria ok.
            if (err instanceof XtreamApiError && err.status === 403 && okCount === 0 && (err.diag?.includes('relay=403') || ++blockedStreak >= 2)) tripped = msg
          }
        })

        // Just needs to be >= xtreamQueue's own concurrency so that queue is never left starved waiting
        // for this pool to hand it more work — the queue is what actually paces requests now.
        runWithConcurrency(tasks, 8).then(() => {
          if (cancelled || myRequest !== requestId.current) return
          if (timer) clearTimeout(timer)
          flush()
          // Todas as categorias falharam: sem isto a tela ficava vazia, sem dizer nada (erro por categoria e silencioso
          // de proposito, mas todas juntas e um erro de verdade).
          setState((s) =>
            s.groups.some((g) => !g.idle) && s.groups.every((g) => g.idle || (g.error && g.items.length === 0))
              ? { ...s, error: s.groups.find((g) => g.error)!.error }
              : s,
          )
        })
      })
      .catch((err) => {
        if (cancelled || myRequest !== requestId.current) return
        setState({
          categories: [],
          groups: [],
          loading: false,
          error: friendlyCatalogError(err),
        })
      })

    return () => {
      cancelled = true
    }
  }, [kind, client, loadCategories, loadItemsForCategory, hideAdultCategories, hiddenCategories, categoryOrder, attempt, want, include])

  const groups = useMemo(() => stableGroups(kind, state.groups), [kind, state.groups])
  // Com erro numa categoria nao oferece mais: pedir mais so repetiria a recusa do provedor.
  const hasMore = useMemo(() => groups.some((g) => g.idle) && !groups.some((g) => g.error), [groups])
  return { ...state, groups, retry, hasMore, loadMore, loadAll }
}

export function useLiveCatalog(windowSize = Infinity, include: string | null = null) {
  const client = useXtream()
  const profile = useActiveProfile()
  const hideAdult = useHideAdult()
  const loadCategories = useCallback((c: ProviderClient) => c.getLiveCategories(), [])
  const loadItems = useCallback((c: ProviderClient, categoryId: string) => c.getLiveStreams(categoryId), [])
  return useCategorizedCatalog<LiveChannel>('live', client, loadCategories, loadItems, hideAdult, profile?.hiddenCategories, profile?.categoryOrder, windowSize, include)
}

export function useMovieCatalog(windowSize = Infinity, include: string | null = null) {
  const client = useXtream()
  const profile = useActiveProfile()
  const hideAdult = useHideAdult()
  const loadCategories = useCallback((c: ProviderClient) => c.getVodCategories(), [])
  const loadItems = useCallback((c: ProviderClient, categoryId: string) => c.getVodStreams(categoryId), [])
  return useCategorizedCatalog<Movie>('movie', client, loadCategories, loadItems, hideAdult, profile?.hiddenCategories, profile?.categoryOrder, windowSize, include)
}

export function useSeriesCatalog(windowSize = Infinity, include: string | null = null) {
  const client = useXtream()
  const profile = useActiveProfile()
  const hideAdult = useHideAdult()
  const loadCategories = useCallback((c: ProviderClient) => c.getSeriesCategories(), [])
  const loadItems = useCallback((c: ProviderClient, categoryId: string) => c.getSeries(categoryId), [])
  return useCategorizedCatalog<SeriesItem>('series', client, loadCategories, loadItems, hideAdult, profile?.hiddenCategories, profile?.categoryOrder, windowSize, include)
}

/** Flattens every loaded item across all category groups, deduped by id. Useful for search/home rails. Inclui as
 * versoes juntadas (mergeVersions): quem procura por id (favoritos, progresso) acha qualquer uma delas. */
export function flattenGroups<T extends { streamId?: number; seriesId?: number; versions?: T[] }>(groups: CategoryGroup<T>[]): T[] {
  const seen = new Set<number>()
  const out: T[] = []
  for (const group of groups) {
    for (const item of group.items.flatMap((i) => i.versions ?? [i])) {
      const id = item.streamId ?? item.seriesId ?? -1
      if (seen.has(id)) continue
      seen.add(id)
      out.push(item)
    }
  }
  return out
}
