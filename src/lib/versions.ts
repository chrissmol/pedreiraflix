import { displayTitle, movieYear, withoutYear } from './displayTitle.ts'
import { searchKey } from './search.ts'

type Named = { name: string; year?: string | null }

// Nome limpo e ano de cada item: a regra roda sobre o catalogo inteiro (dezenas de milhares) a cada fileira montada.
const infoCache = new WeakMap<object, { base: string; year: number | null }>()
function info(item: Named) {
  let k = infoCache.get(item)
  if (k === undefined) infoCache.set(item, (k = { base: searchKey(withoutYear(displayTitle(item.name))), year: movieYear(item) }))
  return k
}
/** So itens com a mesma base podem ser a mesma obra. */
export const baseKey = (item: Named) => info(item).base

/** Uma chave por obra para cada item: nome limpo mais o ano. O provedor poe o "(2026)" so em algumas copias ("Maquina de
 * Guerra" e "Maquina de Guerra (2026)"): sem ano a copia entra na obra que ja tem ano; anos diferentes (refilmagens) ficam separados. */
export function workKeys(items: Named[]): string[] {
  const groups = new Map<string, { id: string; year: number | null }[]>()
  const years = new Map<string, Set<number>>()
  const infos = items.map(info)
  for (const { base, year } of infos) if (year) (years.get(base) ?? years.set(base, new Set()).get(base)!).add(year)
  return infos.map(({ base, year }) => {
    // Jumanji (1995) e Jumanji (2017): um "Jumanji" sem ano nao da para saber de qual e, fica sozinho.
    const lone = year === null && (years.get(base)?.size ?? 0) > 1
    const list = groups.get(base) ?? groups.set(base, []).get(base)!
    const g = lone ? undefined : list.find((x) => year === null || x.year === null || x.year === year)
    if (g) {
      g.year ??= year
      return g.id
    }
    list.push({ id: `${base} ${year ?? ''}${list.length ? ` #${list.length}` : ''}`, year })
    return list[list.length - 1].id
  })
}

/** O provedor cadastra a mesma obra mais de uma vez (dublado, legendado, 4K): sem os enfeites ("[L]", "[4K]"), que o
 * app tira dos nomes, os cartoes ficavam iguais lado a lado. Fica um cartao por obra (nome limpo, com o ano, para nao
 * juntar refilmagens); as outras ficam em `versions`, para escolher na pagina do titulo. Nao muda os itens recebidos:
 * eles ficam no cache e a mesma lista e juntada de novo a cada leitura. Aceita itens ja juntados (fileiras que misturam
 * categorias). */
export function mergeVersions<T extends Named & { streamId?: number; seriesId?: number; versions?: T[] }>(items: T[]): T[] {
  const keys = workKeys(items)
  const at = new Map<string, number>()
  const out: T[] = []
  items.forEach((item, n) => {
    const i = at.get(keys[n])
    if (i === undefined) {
      at.set(keys[n], out.length)
      out.push(item)
    } else {
      const have = out[i].versions ?? [out[i]]
      const idOf = (v: T) => v.streamId ?? v.seriesId
      const extra = (item.versions ?? [item]).filter((v) => !have.some((h) => idOf(h) !== undefined && idOf(h) === idOf(v)))
      if (extra.length) out[i] = { ...out[i], versions: [...have, ...extra] }
    }
  })
  return out
}

/** Um cartao por obra numa lista que junta categorias (busca, "Adicionados recentemente"). */
export function firstPerWork<T extends Named>(items: T[]): T[] {
  const keys = workKeys(items)
  const seen = new Set<string>()
  return items.filter((_, i) => !seen.has(keys[i]) && seen.add(keys[i]))
}

const TAGS: [RegExp, string][] = [
  [/^(l|leg|legendado)$/i, 'Legendado'],
  [/^(d|dub|dublado)$/i, 'Dublado'],
]

/** Nome do botao de cada versao: as marcas entre colchetes do nome cru ("[L]" vira "Legendado", "[4K]" fica 4K).
 * Sem marca nenhuma, "Versao 2". */
export function versionLabel(rawName: string, index: number): string {
  const tags = [...rawName.matchAll(/\[([^\]]+)\]/g)].map(([, t]) => t.trim()).filter(Boolean)
  const labels = [...new Set(tags.map((t) => TAGS.find(([re]) => re.test(t))?.[1] ?? t.toUpperCase()))]
  return labels.length ? labels.join(' · ') : `Versão ${index + 1}`
}
