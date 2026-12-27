import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import CatalogProgress from '../components/CatalogProgress'
import CategoryRow from '../components/CategoryRow'
import ContinueWatchingRow from '../components/ContinueWatchingRow'
import FilterPanel, { ChipGroup, FilterSection } from '../components/FilterPanel'
import StreamingChips from '../components/StreamingChips'
import PosterGrid from '../components/PosterGrid'
import RatingFilter from '../components/RatingFilter'
import Row from '../components/Row'
import Select from '../components/Select'
import { FIRST_CATEGORIES, useMovieCatalog } from '../hooks/useCatalog'
import LoadMoreSentinel from '../components/LoadMoreSentinel'
import type { Movie } from '../types'
import ErrorCard from '../components/ErrorCard'
import NoTitles from '../components/NoTitles'
import { cleanCategoryName } from '../lib/channelGroups'
import { movieYear } from '../lib/displayTitle'
import { genresOf, groupByGenre } from '../lib/genres'
import { useGenreGroups } from '../hooks/useGenreGroups'

type SortKey = 'default' | 'name' | 'recent' | 'rating'
const SORT_LABELS: Record<SortKey, string> = { default: 'Padrão', name: 'Nome (A-Z)', recent: 'Recentes', rating: 'Melhor avaliados' }

function sortMovies(items: Movie[], sort: SortKey): Movie[] {
  if (sort === 'default') return items // same reference — see CategoryRow.tsx for why that matters
  const copy = [...items]
  if (sort === 'name') copy.sort((a, b) => a.name.localeCompare(b.name))
  if (sort === 'recent') copy.sort((a, b) => Number(b.added || 0) - Number(a.added || 0))
  if (sort === 'rating') copy.sort((a, b) => Number(b.rating || 0) - Number(a.rating || 0))
  return copy
}

// Prévia de cada categoria: 10 mil cartões de uma vez (o painel do Christian) travava o celular. O resto fica
// em "Ver tudo", que abre a categoria em grade montada por blocos.
const ROW_LIMIT = 40

export default function MoviesPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const activeCategory = searchParams.get('category')
  const catalog = useMovieCatalog(FIRST_CATEGORIES, activeCategory)
  const { groups: providerGroups, loading, error, retry } = catalog
  // Navega por gênero quando a lista do provedor traz o gênero; senão fica nas categorias dele.
  const groups = useGenreGroups(providerGroups, 'movie')
  // A categoria mora na URL: o "Ver tudo" das fileiras desta mesma pagina so troca o ?category= (sem remontar a
  // pagina), e ler isso uma vez na montagem fazia o link nao abrir nada (Suporte, 21/10). Voltar sai da grade.
  const setActiveCategory = (id: string | null) => setSearchParams(id ? { category: id } : {}, { replace: true })
  const activeGenre = searchParams.get('genre')
  const setActiveGenre = (g: string | null) => {
    const next = new URLSearchParams(searchParams)
    if (g) next.set('genre', g)
    else next.delete('genre')
    setSearchParams(next, { replace: true })
  }
  const [activeYear, setActiveYear] = useState<number | null>(null)
  const [minRating, setMinRating] = useState(0)
  const [sort, setSort] = useState<SortKey>('default')
  // Filtro, ordem e genero olham o catalogo inteiro; categoria do provedor so precisa dela mesma (ja pedida acima).
  const needsAll = (activeCategory != null && !providerGroups.some((g) => g.category.categoryId === activeCategory)) || !!activeGenre || !!activeYear || minRating > 0 || sort !== 'default'
  const { loadAll } = catalog
  useEffect(() => {
    if (needsAll) loadAll()
  }, [needsAll, loadAll])

  // Kept as separate (category, items, loading) tuples rather than one spread `{...g, items: sorted}`
  // object per group: with the default sort, `sortMovies` returns `g.items` completely untouched, so a
  // category whose data hasn't changed keeps the exact same `items` array reference across re-renders —
  // which is what lets CategoryRow's memoization actually skip re-rendering it.
  //
  // No genre filter here on purpose: Xtream only gives it on a per-title detail call, not the base catalog
  // listing, so filtering by it would mean fetching details for every movie — the same provider-hammering
  // cost the catalog's caching/pacing was built to avoid. Category already works as a free genre proxy
  // (providers commonly name categories like "Filmes - Terror"). Year is free: see movieYear.
  // Todos os filtros somam (categoria + ano + nota), pedido no Suporte em 21/10.
  const allYears = useMemo(() => {
    const set = new Set<number>()
    for (const g of groups) for (const m of g.items) {
      const y = movieYear(m)
      if (y) set.add(y)
    }
    return [...set].sort((a, b) => b - a)
  }, [groups])

  const allGenres = useMemo(() => [...new Set(groups.flatMap((g) => g.items.flatMap((m) => genresOf(m.genre))))].sort((a, b) => a.localeCompare(b, 'pt-BR')), [groups])

  const visibleGroups = useMemo(() => {
    const filtered = activeCategory ? groups.filter((g) => g.category.categoryId === activeCategory) : groups
    return filtered
      .map((g) => ({
        category: g.category,
        loading: g.loading,
        items: sortMovies(
          minRating > 0 || activeYear || activeGenre
            ? g.items.filter((m) => (!activeYear || movieYear(m) === activeYear) && (!activeGenre || genresOf(m.genre).includes(activeGenre)) && (minRating === 0 || Number(m.rating) >= minRating))
            : g.items,
          sort,
        ),
      }))
      .filter((g) => g.items.length > 0 || g.loading)
  }, [groups, activeCategory, activeGenre, activeYear, minRating, sort])

  // Dentro de um streaming (Netflix, Globoplay...) as fileiras sao os generos daquele streaming, como na tela normal.
  // Com um genero escolhido (filtro ou "Ver tudo" da fileira) vira grade; sem genero nos titulos, tambem grade.
  const streamRows = useMemo(() => {
    const g = visibleGroups[0]
    if (!activeCategory?.startsWith('s:') || activeGenre || !g) return null
    return groupByGenre([{ ...g, error: null }], 0)
  }, [visibleGroups, activeCategory, activeGenre])

  // Categoria escolhida que falhou no provedor: o erro dela e silencioso nas fileiras, mas aqui ela e a tela inteira.
  const categoryError = !error && activeCategory && visibleGroups.length === 0 ? groups.find((g) => g.category.categoryId === activeCategory)?.error : null
  const noTitles = !error && !categoryError && !loading && groups.length > 0 && visibleGroups.length === 0 && groups.every((g) => !g.loading)
  function clearFilters() {
    setMinRating(0)
    setActiveYear(null)
    setSearchParams({}, { replace: true })
  }

  return (
    <div className="min-h-full pt-[calc(5.5rem+env(safe-area-inset-top))]">
      <div className="mb-6 flex flex-wrap items-center gap-3 px-4 sm:px-10">
        <h1 className="font-display text-headline-md text-white sm:text-headline-lg">Filmes</h1>
        <FilterPanel
          onOpen={loadAll}
          active={[
            sort !== 'default' && { key: 'sort', label: SORT_LABELS[sort], clear: () => setSort('default') },
            minRating > 0 && { key: 'rating', label: `★ ${minRating}+`, clear: () => setMinRating(0) },
            activeYear != null && { key: 'year', label: String(activeYear), clear: () => setActiveYear(null) },
            activeGenre != null && { key: 'genre', label: activeGenre, clear: () => setActiveGenre(null) },
            activeCategory != null && {
              key: 'category',
              label: cleanCategoryName(groups.find((g) => g.category.categoryId === activeCategory)?.category.categoryName ?? 'Categoria'),
              clear: () => setActiveCategory(null),
            },
          ].filter((f) => f !== false)}
        >
          <ChipGroup
            title="Ordenar"
            value={sort}
            onChange={setSort}
            options={(Object.keys(SORT_LABELS) as SortKey[]).map((k) => ({ value: k, label: SORT_LABELS[k] }))}
          />
          <RatingFilter value={minRating} onChange={setMinRating} />
          {allYears.length > 0 && (
            <FilterSection title="Ano">
              <Select
                inline
                label="Ano"
                value={activeYear != null ? String(activeYear) : ''}
                onChange={(v) => setActiveYear(v ? Number(v) : null)}
                options={[{ value: '', label: 'Qualquer ano' }, ...allYears.map((y) => ({ value: String(y), label: String(y) }))]}
              />
            </FilterSection>
          )}
          <FilterSection title="Categoria">
            <Select
              inline
              label="Categoria"
              value={activeCategory ?? ''}
              onChange={(v) => setActiveCategory(v || null)}
              options={[
                { value: '', label: 'Todas as categorias' },
                ...groups.map((g) => ({ value: g.category.categoryId, label: cleanCategoryName(g.category.categoryName) })),
              ]}
            />
          </FilterSection>
          {allGenres.length > 0 && (
            <FilterSection title="Gênero">
              <Select
                inline
                label="Gênero"
                value={activeGenre ?? ''}
                onChange={(v) => setActiveGenre(v || null)}
                options={[{ value: '', label: 'Todos os gêneros' }, ...allGenres.map((g) => ({ value: g, label: g }))]}
              />
            </FilterSection>
          )}
        </FilterPanel>
      </div>

      <StreamingChips groups={groups} active={activeCategory} onPick={setActiveCategory} />
      <ContinueWatchingRow kind="movie" />

      {(error || categoryError) && <ErrorCard message={(error || categoryError)!} onRetry={retry} className="mb-8" />}
      <CatalogProgress groups={groups} label="Carregando filmes" />
      {loading && groups.length === 0 && <Row title="" loading />}

      {noTitles && <NoTitles onClear={clearFilters} />}
      {streamRows ? (
        streamRows.map(({ category, items, loading: groupLoading }) => (
          <CategoryRow
            key={category.categoryId}
            kind="movie"
            title={category.categoryName}
            loading={groupLoading && items.length === 0}
            items={items}
            limit={ROW_LIMIT}
            categoryId={activeCategory ?? undefined}
            extraQuery={`&genre=${encodeURIComponent(category.categoryName)}`}
          />
        ))
      ) : activeCategory ? (
        // A single category picked (category filter, or the "Ver tudo" deep link) — a grid to browse
        // the whole thing beats a horizontal-scroll row, which only made sense as a compact preview
        // sitting among a stack of other categories.
        <PosterGrid kind="movie" items={visibleGroups[0]?.items ?? []} loading={visibleGroups[0]?.loading} />
      ) : (
        visibleGroups.map(({ category, items, loading: groupLoading }) => (
          <CategoryRow
            key={category.categoryId}
            kind="movie"
            title={cleanCategoryName(category.categoryName)}
            loading={groupLoading && items.length === 0}
            items={items}
            limit={ROW_LIMIT}
            categoryId={category.categoryId}
          />
        ))
      )}
      <LoadMoreSentinel groups={catalog.groups} hasMore={catalog.hasMore} loadMore={catalog.loadMore} />
    </div>
  )
}
