import { cached } from './cache'
import { displayTitle } from './displayTitle'
import { searchKey } from './search'

/** Titulos que a IA do Worker (/api/sugestoes) acha que combinam com uma frase ou com um titulo. Sem IA, cota do dia
 * acabada ou erro: lista vazia (e nao fica no cache, entao volta a tentar depois). */
export function aiTitles(params: { q: string } | { like: string; kind: 'movie' | 'tv' }): Promise<string[]> {
  const qs = new URLSearchParams(params)
  return cached(`sugestoes:${qs}`, async () => {
    const res = await fetch(`/api/sugestoes?${qs}`)
    if (res.status !== 200) throw new Error('sem sugestoes')
    return ((await res.json()) as { titles: string[] }).titles
  }).catch(() => [])
}

// "Interestelar (2014) [4K]" e "interestelar" sao o mesmo titulo; o ano e os enfeites do provedor nao contam.
const titleKey = (name: string) => searchKey(displayTitle(name).replace(/\(\d{4}\)/g, ''))

// Nome -> titulo do catalogo inteiro, por lista de grupos: "Em alta", "Parecidos" e a saga (uma vez por parte) procuravam
// em dezenas de milhares de nomes a cada chamada.
const indexes = new WeakMap<object, Map<string, unknown>>()

/** Acha no catalogo os titulos sugeridos, pelo nome exato (sem acento, enfeites e ano), na ordem da sugestao. */
export function findInCatalog<T extends { name: string }>(groups: { items: T[] }[], titles: string[]): T[] {
  if (titles.length === 0) return []
  let byKey = indexes.get(groups) as Map<string, T> | undefined
  if (!byKey) {
    indexes.set(groups, (byKey = new Map<string, T>()))
    for (const g of groups) {
      for (const item of g.items) {
        const key = titleKey(item.name)
        if (!byKey.has(key)) byKey.set(key, item)
      }
    }
  }
  const found = titles.map((t) => byKey!.get(titleKey(t))).filter((x): x is T => !!x)
  return [...new Set(found)]
}

/** Nomes em alta na semana pelo TMDB (/api/em-alta). Sem token ou erro: lista vazia e a fileira nao aparece. */
export function trendingTitles(kind: 'movie' | 'tv'): Promise<string[]> {
  return cached(`em-alta:${kind}`, async () => {
    const res = await fetch(`/api/em-alta?kind=${kind}`)
    if (res.status !== 200) throw new Error('sem em alta')
    return ((await res.json()) as { titles: string[] }).titles
  }).catch(() => [])
}

/** Ator ou diretor com esse nome e os titulos dele pelo TMDB (/api/pessoa). Nao e pessoa, sem token ou erro: null. */
export function personTitles(q: string): Promise<{ name: string; directing: boolean; titles: string[] } | null> {
  return cached(`pessoa:${q.toLowerCase()}`, async () => {
    const res = await fetch(`/api/pessoa?q=${encodeURIComponent(q)}`)
    // Sem resposta nao vai para o cache: erro passageiro (cota, rede) nao pode esconder a pessoa depois.
    if (res.status !== 200) throw new Error('sem pessoa')
    return (await res.json()) as { name: string; directing: boolean; titles: string[] }
  }).catch(() => null)
}

/** Os filmes da mesma colecao do TMDB (/api/saga), em ordem de lancamento. Sem colecao, sem token ou erro: null. */
export function sagaTitles(title: string, year: string | null): Promise<{ name: string; parts: { title: string; original: string; year: string }[] } | null> {
  const qs = new URLSearchParams({ title, ...(year && /^\d{4}$/.test(year) ? { year } : {}) })
  return cached(`saga:${qs}`, async () => {
    const res = await fetch(`/api/saga?${qs}`)
    if (res.status !== 200) throw new Error('sem saga')
    return (await res.json()) as { name: string; parts: { title: string; original: string; year: string }[] }
  }).catch(() => null)
}
