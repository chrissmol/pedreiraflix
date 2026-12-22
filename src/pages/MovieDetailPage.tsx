import { isTv } from '../lib/device'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import BlockedByProfile from '../components/BlockedByProfile'
import CastList from '../components/CastList'
import DetailHero from '../components/DetailHero'
import DownloadButton from '../components/DownloadButton'
import { Check, Eye, FileArrowDown, Play, Plus, RefreshCw } from '../components/icons'
import { cached } from '../lib/cache'
import { useXtream } from '../hooks/useXtream'
import { useHideAdult } from '../hooks/useHideAdult'
import { isCategoryBlocked } from '../lib/parentalControl'
import { blockedForKids, getAiSynopsis, getTmdbInfo, type TmdbInfo } from '../lib/tmdb'
import { formatRemaining, formatRuntime } from '../components/videoPlayerUtils'
import { useLibraryStore } from '../store/library'
import { useActiveProfile, useActiveProfileId } from '../store/profiles'
import type { MovieDetails } from '../types'
import SimilarRow from '../components/SimilarRow'
import SagaRow from '../components/SagaRow'
import { MovieVersions } from '../components/VersionPicker'
import PageLoading from '../components/PageLoading'
import ErrorCard from '../components/ErrorCard'
import { friendlyCatalogError } from '../hooks/useCatalog'

export default function MovieDetailPage() {
  const { id } = useParams<{ id: string }>()
  const client = useXtream()
  const navigate = useNavigate()
  const [movie, setMovie] = useState<MovieDetails | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [blocked, setBlocked] = useState(false)
  const [attempt, setAttempt] = useState(0)

  const profileId = useActiveProfileId()
  const isKids = Boolean(useActiveProfile()?.isKids)
  const hideAdult = useHideAdult()
  const toggleFavorite = useLibraryStore((s) => s.toggleFavorite)
  const isFavorite = useLibraryStore((s) => s.isFavorite(profileId, 'movie', Number(id)))
  const watched = useLibraryStore((s) => Boolean(s.watched[`${profileId}:movie-${id}`]))
  const setWatched = useLibraryStore((s) => s.setWatched)
  const progress = useLibraryStore((s) => s.progress[`${profileId}:movie-${id}`])
  const removeProgress = useLibraryStore((s) => s.removeProgress)

  useEffect(() => {
    if (!client || !id) return
    let cancelled = false
    // oxlint-disable-next-line react/set-state-in-effect -- route/profile changes start a new detail request.
    setLoading(true)
    setBlocked(false)
    setError(null)
    cached(`movie-info:${id}`, () => client.getVodInfo(Number(id)))
      .then((data) => {
        if (cancelled) return
        setMovie(data)
        // A direct link/bookmark bypasses the already-filtered catalog lists, so this is checked again here.
        if (hideAdult) isCategoryBlocked(client, 'movie', data.categoryId).then((value) => !cancelled && setBlocked(value))
      })
      .catch((err) => {
        if (!cancelled) setError(friendlyCatalogError(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [client, id, hideAdult, attempt])

  const [tmdb, setTmdb] = useState<TmdbInfo | null>(null)
  useEffect(() => {
    if (!movie) return
    let cancelled = false
    getTmdbInfo(movie.name, movie.releaseDate).then((info) => !cancelled && setTmdb(info))
    return () => {
      cancelled = true
    }
  }, [movie])

  // Sem sinopse do provedor nem do TMDB em portugues: a IA traduz a do TMDB em ingles.
  const [aiPlot, setAiPlot] = useState<{ id: number; text: string | null } | null>(null)
  const needsAiPlot = Boolean(movie && tmdb && !movie.plot && !tmdb.overview)
  useEffect(() => {
    if (!movie || !needsAiPlot) return
    let cancelled = false
    getAiSynopsis(movie.name, movie.releaseDate, 'movie').then((text) => !cancelled && setAiPlot({ id: movie.streamId, text }))
    return () => {
      cancelled = true
    }
  }, [movie, needsAiPlot])

  if (loading) return <PageLoading />
  if (blocked) return <BlockedByProfile />
  // shortcut: a idade so e conferida aqui no detalhe (as listas nao perguntam ao TMDB titulo por titulo).
  if (isKids && blockedForKids(tmdb?.certification)) return <BlockedByProfile certification={tmdb?.certification} />
  if (error) return <ErrorCard message={error} onRetry={() => setAttempt((n) => n + 1)} className="mt-32" />
  if (!movie) return <ErrorCard message="Filme não encontrado." className="mt-32" />

  const backdrop = movie.backdropPath[0] || movie.streamIcon
  // The provider's own data wins; TMDB only fills what it left empty.
  const year = movie.releaseDate?.slice(0, 4) || tmdb?.year
  const genre = movie.genre || tmdb?.genres.join(', ')
  const aiText = aiPlot?.id === movie.streamId ? aiPlot.text : null
  const plot = movie.plot || tmdb?.overview || aiText
  // Xtream hands duration over as a raw clock string ("01:32:00"), which reads like a timestamp rather
  // than a length — every streaming service shows "1h 32min" here instead.
  const chips = [year, formatRuntime(movie.duration)].filter(Boolean) as string[]

  const play = () =>
    navigate(
      `/watch/movie/${movie.streamId}?ext=${movie.containerExtension}&name=${encodeURIComponent(movie.name)}&image=${encodeURIComponent(movie.streamIcon || '')}`,
    )

  return (
    <div className="min-h-full pb-16">
      <DetailHero
        title={movie.name}
        backdrop={backdrop}
        imdbRating={tmdb?.imdbRating}
        tmdbRating={tmdb?.rating}
        logo={tmdb?.logo}
        certification={tmdb?.certification}
        plotNote={plot && plot === aiText ? 'Sinopse traduzida por IA' : null}
        chips={chips}
        status={watched ? { label: 'Assistido', done: true } : null}
        genre={genre}
        plot={plot}
        credits={[
          { label: 'Direção', value: movie.director },
        ]}
        cast={<CastList people={tmdb?.cast} fallback={movie.cast} />}
        actions={
          <>
            <button onClick={play} className="btn-primary flex-1 sm:flex-none">
              <Play className="h-5 w-5" />
              {progress ? (
                <span className="whitespace-nowrap text-left leading-tight">
                  Continuar
                  <span className="block text-body-sm font-normal text-white/80">{formatRemaining(progress.positionSeconds, progress.durationSeconds)}</span>
                </span>
              ) : (
                'Assistir'
              )}
            </button>
            {progress && (
              <button
                onClick={() => {
                  removeProgress(profileId, `movie-${movie.streamId}`)
                  play()
                }}
                className="btn-secondary"
              >
                <RefreshCw className="h-5 w-5" /> Do início
              </button>
            )}
            <button
              onClick={() =>
                toggleFavorite(profileId, { kind: 'movie', id: movie.streamId, name: movie.name, image: movie.streamIcon })
              }
              aria-label={isFavorite ? 'Na lista' : 'Minha lista'}
              title={isFavorite ? 'Na lista' : 'Minha lista'}
              className={`btn-icon sm:w-auto sm:gap-2 sm:px-6 sm:text-label-md ${isFavorite ? 'text-brand-300' : ''}`}
            >
              {isFavorite ? <Check className="h-5 w-5" /> : <Plus className="h-5 w-5" />}
              <span className="hidden sm:inline">{isFavorite ? 'Na lista' : 'Minha lista'}</span>
            </button>
            <button
              onClick={() => setWatched(profileId, [`movie-${movie.streamId}`], !watched)}
              aria-pressed={watched}
              aria-label={watched ? 'Visto (desmarcar)' : 'Marcar como visto'}
              title={watched ? 'Visto (desmarcar)' : 'Marcar como visto'}
              className={`btn-icon sm:w-auto sm:gap-2 sm:px-6 sm:text-label-md ${watched ? 'text-done' : ''}`}
            >
              {watched ? <Check className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
              <span className="hidden sm:inline">{watched ? 'Visto' : 'Marcar como visto'}</span>
            </button>
            <DownloadButton
              kind="movie"
              id={movie.streamId}
              ext={movie.containerExtension}
              name={movie.name}
              image={movie.streamIcon}
            />
            {client && !isTv && (
              <a
                href={client.downloadUrl('movie', movie.streamId, movie.containerExtension, movie.name)}
                download
                title="Baixar o arquivo original (fora do app)"
                aria-label="Baixar arquivo"
                // No celular so fica o "baixar para ver offline": dois botoes de download so com icone confundiam
                // (estresse do APK, 08/10), e baixar o arquivo cru no celular raramente e o que se quer.
                className="btn-icon hidden sm:inline-flex sm:w-auto sm:gap-2 sm:px-6 sm:text-label-md"
              >
                {/* Not the same glyph as the offline download beside it: with labels hidden on phones, two
                    identical arrows gave no way to tell "save into the app" from "save to the device". */}
                <FileArrowDown className="h-5 w-5" /> <span className="hidden sm:inline">Baixar arquivo</span>
              </a>
            )}
          </>
        }
        footnote={
          <>
            <MovieVersions id={movie.streamId} />
            {tmdb && (
              <p className="mt-6 flex items-center gap-2 text-body-sm text-on-surface-muted">
                <img src="/tmdb.svg" alt="TMDB" className="h-6 w-6 shrink-0" />
                Dados complementares do TMDB. Este produto usa a API do TMDB, mas não é endossado nem certificado por ele.
              </p>
            )}
          </>
        }
      />
      <SagaRow name={movie.name} year={movie.releaseDate?.slice(0, 4) || null} id={movie.streamId} />
      <SimilarRow kind="movie" name={movie.name} id={movie.streamId} />
    </div>
  )
}
