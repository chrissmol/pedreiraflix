import { useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMovieCatalog, useSeriesCatalog } from '../hooks/useCatalog'
import type { Movie, SeriesItem } from '../types'
import { baseKey, versionLabel, workKeys } from '../lib/versions'

/** "Versoes": as outras vezes que o provedor cadastrou esta obra (dublado, legendado, 4K). Nas listas elas viram um
 * cartao so (lib/versions); aqui se escolhe qual abrir. Procura no catalogo todo, porque cada versao pode estar numa
 * categoria. So aparece com duas ou mais. */
export function MovieVersions({ id }: { id: number }) {
  const { groups } = useMovieCatalog()
  const all = useMemo(() => groups.flatMap((g) => g.items.flatMap((m) => m.versions ?? [m])), [groups])
  return <Versions items={all} id={id} path="/movies" />
}

export function SeriesVersions({ id }: { id: number }) {
  const { groups } = useSeriesCatalog()
  const all = useMemo(() => groups.flatMap((g) => g.items.flatMap((s) => s.versions ?? [s])), [groups])
  return <Versions items={all} id={id} path="/series" />
}

const idOf = (i: Movie | SeriesItem) => ('seriesId' in i ? i.seriesId : i.streamId)

function Versions({ items, id, path }: { items: (Movie | SeriesItem)[]; id: number; path: string }) {
  const navigate = useNavigate()
  const versions = useMemo(() => {
    const found = items.find((i) => idOf(i) === id)
    if (!found) return []
    // Tela de um titulo so: basta comparar os de mesmo nome, nao o catalogo inteiro.
    const same = items.filter((i) => baseKey(i) === baseKey(found)).map((i) => ({ id: idOf(i), name: i.name }))
    const keys = workKeys(same)
    const key = keys[same.findIndex((i) => i.id === id)]
    const seen = new Set<number>()
    return same.filter((i, n) => keys[n] === key && !seen.has(i.id) && seen.add(i.id))
  }, [items, id])
  if (versions.length < 2) return null
  return (
    <div className="mt-6 flex flex-wrap items-center gap-2" role="group" aria-label="Versões">
      <span className="text-label-md text-on-surface-variant">Versões</span>
      {versions.map((v, i) => (
        <button
          key={v.id}
          type="button"
          aria-pressed={v.id === id}
          onClick={() => v.id !== id && navigate(`${path}/${v.id}`, { replace: true })}
          className={`btn-secondary h-10 px-4 text-body-sm sm:px-4 ${v.id === id ? 'border-brand-500/60 text-brand-300' : ''}`}
        >
          {versionLabel(v.name, i)}
        </button>
      ))}
    </div>
  )
}
