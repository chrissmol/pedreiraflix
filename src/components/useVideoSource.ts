import type Hls from 'hls.js'
import type { RefObject } from 'react'
import { useEffect, useRef } from 'react'
import { useJunto } from '../lib/junto'
import { LIVE_AUTO_RETRY_MS, LIVE_ZAP_DELAY_MS, type AudioTrack, type Setter, type SubtitleTrack } from './videoPlayerTracks'
import type { QualityLevel } from './VideoPlayerQualityMenu'
import {
  CHANNEL_BLOCKED_MESSAGE,
  CHANNEL_NOT_FOUND_MESSAGE,
  REFUSED_MESSAGE,
  estimateInitialBandwidthBps,
  liveOpenedRecently,
  markLiveOpen,
  refusedMessage,
  SCREEN_FULL_MAX_RETRIES,
  SCREEN_FULL_NOTE,
  SCREEN_LIMIT_MESSAGE,
  SCREEN_STALE_MESSAGE,
  SCREEN_RELEASE_NOTE,
  SCREEN_RELEASE_RETRY_MS,
} from './videoPlayerUtils'

interface Params {
  videoRef: RefObject<HTMLVideoElement | null>
  hlsRef: RefObject<Hls | null>
  src: string
  isHls: boolean
  isLive: boolean
  autoPlay: boolean
  startAt: number
  nativeHls: boolean
  fastLive: boolean
  retryToken: number
  savedVolume: number
  onProgress?: (currentTime: number, duration: number) => void
  onEnded: () => void
  setVolumePrefs: (volume: number, muted: boolean) => void
  setError: Setter<string | null>
  setBuffering: Setter<boolean>
  setLevels: Setter<QualityLevel[]>
  setCurrentLevel: Setter<number>
  setUsingHlsJs: Setter<boolean>
  setAutoPickedHeight: Setter<number | null>
  setAudioTracks: Setter<AudioTrack[]>
  setCurrentAudioTrack: Setter<number>
  setSubtitleTracks: Setter<SubtitleTrack[]>
  setCurrentSubtitleTrack: Setter<number>
  setNeedsUnmutePrompt: Setter<boolean>
  setDownloadedPct: Setter<number | null>
  setNextUpVisible: Setter<boolean>
  setNextUpDismissed: Setter<boolean>
  setPlaybackRate: Setter<number>
  setDuration: Setter<number>
  setCurrentTime: Setter<number>
  setIsPlaying: Setter<boolean>
  setVolume: Setter<number>
  setIsMuted: Setter<boolean>
  setRetryToken: Setter<number>
}

let fullRetries = { src: '', n: 0 }

// Diagnostico no cartao de erro (video que o navegador recusou): o <video> nao diz o motivo, entao mostra o codigo do erro
// dele e o que o pedido de 1 byte devolveu (status, tipo, Content-Range). Sem isto a causa so se prova no aparelho.
function probeDetail(res: Response | null, video: HTMLVideoElement) {
  const h = (n: string) => res?.headers.get(n)
  return [
    `erro ${video.error?.code ?? '?'}`,
    res && `http ${res.status}`,
    h('content-type'),
    h('content-range') && `range ${h('content-range')}`,
    res && !h('accept-ranges') && 'sem accept-ranges',
  ].filter(Boolean).join(' · ')
}

export function useVideoSource({
  videoRef,
  hlsRef,
  src,
  isHls,
  isLive,
  autoPlay,
  startAt,
  nativeHls,
  fastLive,
  retryToken,
  savedVolume,
  onProgress,
  onEnded,
  setVolumePrefs,
  setError,
  setBuffering,
  setLevels,
  setCurrentLevel,
  setUsingHlsJs,
  setAutoPickedHeight,
  setAudioTracks,
  setCurrentAudioTrack,
  setSubtitleTracks,
  setCurrentSubtitleTrack,
  setNeedsUnmutePrompt,
  setDownloadedPct,
  setNextUpVisible,
  setNextUpDismissed,
  setPlaybackRate,
  setDuration,
  setCurrentTime,
  setIsPlaying,
  setVolume,
  setIsMuted,
  setRetryToken,
}: Params) {
  const volumeSaveTimeout = useRef<ReturnType<typeof setTimeout> | null>(null)
  // No HLS nativo o "Rápido" nao reconfigura nada (ver useNativeHls), entao nao recarrega o video.
  const hlsJsFastLive = nativeHls ? false : fastLive
  // Trocar de canal em sequencia (zapear) abria o endereco de cada canal pelo caminho: cada abertura vira uma sessao
  // (tela) no provedor, que so a solta depois de um tempo. Passar por 3 canais deixava 3 telas ocupadas sem ninguem
  // assistindo. Por isso, depois do primeiro canal, so abre quando a pessoa para (ver LIVE_ZAP_DELAY_MS).
  const opened = useRef(false)
  // O efeito abaixo roda uma vez por video, antes de a serie carregar: preso ao onEnded do primeiro render, o episodio que
  // abria o player acabava e nao ia para o proximo.
  const endedRef = useRef(onEnded)
  useEffect(() => {
    endedRef.current = onEnded
  })

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    setError(null)
    setBuffering(true)
    setLevels([])
    setCurrentLevel(-1)
    setUsingHlsJs(false)
    setAutoPickedHeight(null)
    setAudioTracks([])
    setCurrentAudioTrack(-1)
    setSubtitleTracks([])
    setCurrentSubtitleTrack(-1)
    setNeedsUnmutePrompt(false)
    setDownloadedPct(null)
    setNextUpVisible(false)
    setNextUpDismissed(false)
    // Restore the volume level from last time instead of always starting at 100%.
    video.volume = savedVolume
    // Sempre abre com som: um mudo salvo (inclusive o que versoes antigas gravaram sozinhas pelo autoplay) deixava o
    // convidado da sala sem som e sem o botao "Ativar som". O volume continua o da ultima vez.
    video.muted = false
    // Playback rate is a per-title choice (e.g. lectures vs. movies), not a saved preference, so each new title starts at 1x.
    video.playbackRate = 1
    setPlaybackRate(1)

    let hls: Hls | null = null
    let cancelled = false
    // Recusa (403) logo depois de abrir canais ao vivo: o provedor ainda segura essas telas. Explica e tenta de novo.
    function refused(msg: string) {
      if (cancelled) return
      // Provedor confirmou as telas cheias (mesmo sem canal aberto aqui: outra aba, reabertura do app, conexao que ainda nao
      // expirou la): espera e tenta de novo, no maximo SCREEN_FULL_MAX_RETRIES vezes por titulo, em vez de erro seco.
      const full = msg.startsWith(SCREEN_LIMIT_MESSAGE) || msg.startsWith(SCREEN_STALE_MESSAGE)
      if (full && fullRetries.src !== src) fullRetries = { src, n: 0 }
      // 403 que nao e limite de telas (canal popular recusado na hora, 02/12): costuma passar sozinho, entao ao vivo
      // tenta de novo ate 3 vezes (a URL e refeita) em vez de largar o erro seco no primeiro.
      const plain = isLive && msg.startsWith(REFUSED_MESSAGE)
      if (plain && fullRetries.src !== src) fullRetries = { src, n: 0 }
      const waiting = liveOpenedRecently() || (full && fullRetries.n < SCREEN_FULL_MAX_RETRIES) || (plain && fullRetries.n < 3)
      if (!waiting) return setError(msg)
      if (full || plain) fullRetries.n++
      setError(msg + (full && !liveOpenedRecently() ? SCREEN_FULL_NOTE : SCREEN_RELEASE_NOTE))
      setTimeout(() => !cancelled && setRetryToken((t) => t + 1), SCREEN_RELEASE_RETRY_MS)
    }
    let networkRetries = 0
    const MAX_NETWORK_RETRIES = 4
    // Mudo imposto pela regra de autoplay (nao escolha da pessoa): nao vai para as preferencias, senao o proximo titulo
    // (ex.: o da sala do "Assistir junto") ja comecaria mudo, sem o botao "Ativar som".
    let forcedMute = false

    function onWaiting() {
      setBuffering(true)
    }
    function onPlaying() {
      setBuffering(false)
      networkRetries = 0
    }
    // A single failed attempt used to be final — if `video.play()` rejected for a reason other than
    // the well-known "needs a gesture" case (e.g. it raced the source not being fully ready yet), the
    // player was stuck showing the big play button forever even though nothing was actually blocking
    // playback. Retrying from every readiness event (loadedmetadata, canplay, and again once buffering
    // clears) catches that instead of committing to whichever event happened to fire first.
    function onCanPlay(e: Event) {
      setBuffering(false)
      // Pausou e pulou 10 s (ou arrastou a barra): o `canplay` do salto religava o video sozinho. O autoplay e para comecar
      // a tocar; video que ja tocou e esta pausado fica pausado. O `canplay` feito na mao pelo Assistir junto
      // (JuntoSync.tocar, isTrusted falso) e um pedido de play de verdade e segue valendo.
      if (e.isTrusted && video?.paused && video.played.length > 0) return
      attemptAutoplay()
    }
    // O <video> nao expoe o status HTTP, entao quando ele falha (MP4, ou HLS nativo do Safari/AirPlay —
    // o hls.js trata os proprios erros) um pedido de 1 byte descobre se foi o provedor recusando.
    function onVideoError() {
      if (hls || !video) return
      const fallback = isHls
        ? 'Erro ao carregar o stream. Verifique a conexão ou o canal.'
        : 'Não foi possível reproduzir este arquivo. Formato pode não ser suportado pelo navegador.'
      fetch(video.currentSrc || src, { headers: { Range: 'bytes=0-0' } })
        .then(async (res) => {
          // Sem isto, um provedor que ignora o Range deixava o arquivo inteiro (GBs) baixando atras da sondagem.
          if (res.status !== 403) res.body?.cancel()
          // Anexa o corpo do 403 ("host not allowed" = nosso Worker; outro texto = provedor/Cloudflare) para a causa aparecer no cartao.
          const msg = res.status === 403 ? `${await refusedMessage()} (${(await res.text().catch(() => '')).trim().slice(0, 80) || 'sem detalhe'})` : fallback
          if (res.status === 403) refused(msg)
          else if (!cancelled) setError(msg === fallback ? `${fallback} (${probeDetail(res, video)})` : msg)
        })
        .catch((e) => !cancelled && setError(`${fallback} (${probeDetail(null, video)}; sondagem: ${e?.name || 'falhou'})`))
    }
    async function attemptAutoplay() {
      // "Assistir junto" espera todo mundo carregar: quem abriu o titulo so toca quando a sala mandar.
      if (!autoPlay || !video || !video.paused || useJunto.getState().waiting) return
      try {
        await video.play()
      } catch {
        // Browsers reject autoplay-with-sound without a prior user gesture.
        // Fall back to a muted autoplay (universally allowed) so playback
        // actually starts, and surface a one-tap "unmute" prompt instead of
        // leaving a black screen with no visible next step.
        if (!video || !video.paused) return
        forcedMute = true
        video.muted = true
        try {
          await video.play()
          setNeedsUnmutePrompt(true)
        } catch {
          // Genuinely blocked (e.g. autoplay disabled site-wide) — the big play button is the fallback,
          // and the canplay/playing retries above will pick it back up the moment that stops being true.
        }
      }
    }
    function onLoadedMetadata() {
      if (!video) return
      if (startAt > 0 && startAt < video.duration) video.currentTime = startAt
      setDuration(Number.isFinite(video.duration) ? video.duration : 0)
      attemptAutoplay()
    }
    function onTimeUpdate() {
      if (!video) return
      setCurrentTime(video.currentTime)
      onProgress?.(video.currentTime, video.duration || 0)
    }
    function onDurationChange() {
      if (video) setDuration(Number.isFinite(video.duration) ? video.duration : 0)
    }
    function onDownloadProgress() {
      // How much of the file the browser has actually buffered ahead, as a
      // percentage of total duration — the same signal players use to draw
      // the light-gray "buffered" bar. Only meaningful once duration is known
      // and finite (live streams report Infinity and have no fixed end).
      if (!video || isLive || !Number.isFinite(video.duration) || video.duration <= 0) return
      if (video.buffered.length === 0) return
      const bufferedEnd = video.buffered.end(video.buffered.length - 1)
      setDownloadedPct(Math.min(100, Math.round((bufferedEnd / video.duration) * 100)))
    }
    function onVideoEnded() {
      endedRef.current()
    }
    function onPlay() {
      setIsPlaying(true)
    }
    function onPause() {
      setIsPlaying(false)
    }
    function onVolumeChange() {
      if (!video) return
      setVolume(video.volume)
      setIsMuted(video.muted)
      if (!video.muted) {
        setNeedsUnmutePrompt(false)
        forcedMute = false
      }
      if (forcedMute) return
      // Debounced so dragging the slider doesn't write to localStorage on every tick.
      if (volumeSaveTimeout.current) clearTimeout(volumeSaveTimeout.current)
      volumeSaveTimeout.current = setTimeout(() => {
        if (video) setVolumePrefs(video.volume, video.muted)
      }, 300)
    }

    video.addEventListener('loadedmetadata', onLoadedMetadata)
    video.addEventListener('timeupdate', onTimeUpdate)
    video.addEventListener('durationchange', onDurationChange)
    video.addEventListener('progress', onDownloadProgress)
    video.addEventListener('waiting', onWaiting)
    video.addEventListener('playing', onPlaying)
    video.addEventListener('canplay', onCanPlay)
    video.addEventListener('error', onVideoError)
    video.addEventListener('play', onPlay)
    video.addEventListener('pause', onPause)
    video.addEventListener('volumechange', onVolumeChange)
    video.addEventListener('ended', onVideoEnded)

    async function setup() {
      if (!video) return
      if (isHls && !nativeHls) {
        // hls.js (~250KB) is only needed for live channels; VOD plays as
        // plain mp4/webm, so keep it out of the main bundle.
        const { default: HlsCtor } = await import('hls.js')
        if (cancelled || !video) return

        if (HlsCtor.isSupported()) {
          setUsingHlsJs(true)
          hls = new HlsCtor({
            enableWorker: true,
            lowLatencyMode: false,
            // This provider's origin is measurably flaky (observed 502/504s
            // and multi-second latency spikes under load), so a very tight
            // live-edge buffer stalls constantly waiting on segments that
            // aren't ready yet. 3 segments (~18-21s) is close to hls.js's own
            // default and gives enough cushion to ride out a slow fragment
            // without rebuffering, while staying well short of the old
            // 4-segment/90s config's delay. `fastLive` trades that cushion
            // away on request (see the toggle in the controls bar) — less
            // delay, more risk of rebuffering on this same flaky origin.
            // Em segundos, nao em segmentos: com segmentos curtos (2 s) "3 segmentos" davam so 6 s de folga. Simulando
            // picos de 3-9 s e 5% de 502 por 100 s: 6 s de folga = 6 travadas; 10 s = 2-4; 20 s = 1 (0 s parado).
            maxBufferLength: fastLive ? 8 : 30,
            maxMaxBufferLength: fastLive ? 16 : 60,
            // Ao vivo nao se volta no tempo, mas o hls.js guarda tudo que ja passou (padrao: sem limite) ate o navegador
            // reclamar: canal ligado o dia todo enchia a memoria da TV. VOD segue com o padrao.
            ...(isLive ? { backBufferLength: 30 } : {}),
            liveSyncDuration: fastLive ? 6 : 16,
            liveMaxLatencyDuration: fastLive ? 14 : 48,
            manifestLoadingMaxRetry: 6,
            manifestLoadingRetryDelay: 1000,
            levelLoadingMaxRetry: 6,
            fragLoadingMaxRetry: 6,
            fragLoadingRetryDelay: 1000,
            // Auto quality selection (startLevel -1). If the browser can tell
            // us the connection is already fast, seed the estimator with that
            // instead of hls.js's conservative default guess (~500kbps), so a
            // good connection jumps straight to a high level like a real
            // streaming service instead of ramping up from the bottom.
            startLevel: -1,
            capLevelToPlayerSize: true,
            abrEwmaDefaultEstimate: estimateInitialBandwidthBps() ?? 500_000,
          })
          hlsRef.current = hls
          hls.loadSource(src)
          hls.attachMedia(video)

          hls.on(HlsCtor.Events.LEVEL_LOADED, (_evt, data) => {
            if (cancelled || !isLive || data.details.live) return
            hls?.destroy()
            refusedMessage(CHANNEL_BLOCKED_MESSAGE).then((msg) => !cancelled && setError(msg))
          })
          hls.on(HlsCtor.Events.MANIFEST_PARSED, (_evt, data) => {
            if (cancelled) return
            if (data.levels.length > 1) {
              setLevels(
                data.levels.map((lvl, index) => ({ index, height: lvl.height, bitrate: lvl.bitrate })),
              )
            }
          })
          hls.on(HlsCtor.Events.LEVEL_SWITCHED, (_evt, data) => {
            if (cancelled) return
            const level = hls?.levels[data.level]
            if (level) setAutoPickedHeight(level.height)
          })
          hls.on(HlsCtor.Events.AUDIO_TRACKS_UPDATED, (_evt, data) => {
            if (cancelled) return
            setAudioTracks(
              data.audioTracks.map((t, i) => ({ id: i, name: t.name || t.lang || `Faixa ${i + 1}`, lang: t.lang })),
            )
            setCurrentAudioTrack(hls?.audioTrack ?? -1)
          })
          hls.on(HlsCtor.Events.AUDIO_TRACK_SWITCHED, (_evt, data) => {
            if (!cancelled) setCurrentAudioTrack(data.id)
          })
          hls.on(HlsCtor.Events.SUBTITLE_TRACKS_UPDATED, (_evt, data) => {
            if (cancelled) return
            setSubtitleTracks(
              data.subtitleTracks.map((t, i) => ({ id: i, name: t.name || t.lang || `Faixa ${i + 1}`, lang: t.lang })),
            )
          })

          hls.on(HlsCtor.Events.ERROR, (_evt, data) => {
            // Lista do canal com 404 o hls.js repete sem fim e sem erro fatal (console do Christian, 09/10: ~35x o
            // mesmo /auth/<token>). Com 1 tela na conta, insistir segura a tela no provedor e ele recusa tudo.
            const isPlaylist =
              data.details === HlsCtor.ErrorDetails.MANIFEST_LOAD_ERROR || data.details === HlsCtor.ErrorDetails.LEVEL_LOAD_ERROR
            if (isPlaylist && data.response?.code === 404) {
              setError(CHANNEL_NOT_FOUND_MESSAGE)
              hls?.destroy()
              return
            }
            if (!data.fatal) return
            switch (data.type) {
              case HlsCtor.ErrorTypes.NETWORK_ERROR:
                // Recusa do provedor nao melhora tentando de novo — so gastaria as 4 tentativas.
                if (data.response?.code === 403) {
                  const failed = data.url
                  hls?.destroy()
                  // Anexa o corpo e o x-upstream-status do 403 (como no HLS nativo): mostra se foi o provedor ou o Worker.
                  refusedMessage().then(async (m) => {
                    if (m !== REFUSED_MESSAGE || !failed) return refused(m)
                    const r = await fetch(failed, { headers: { Range: 'bytes=0-0' } }).catch(() => null)
                    const body = r ? (await r.text().catch(() => '')).trim().slice(0, 80) : ''
                    refused(`${m} (${[r?.headers.get('x-upstream-status'), body].filter(Boolean).join(' · ') || 'sem detalhe'})`)
                  })
                  break
                }
                networkRetries += 1
                if (networkRetries <= MAX_NETWORK_RETRIES) {
                  setBuffering(true)
                  hls?.startLoad()
                } else {
                  setError('Sinal instável: não foi possível reconectar ao stream.')
                  // Ao vivo (TV, Windows, site): sem isto o canal ficava parado ate alguem apertar "Tentar novamente".
                  if (isLive) setTimeout(() => !cancelled && setRetryToken((t) => t + 1), LIVE_AUTO_RETRY_MS)
                }
                break
              case HlsCtor.ErrorTypes.MEDIA_ERROR:
                hls?.recoverMediaError()
                break
              default:
                setError('Erro ao carregar o stream. Verifique a conexão ou o canal.')
                hls?.destroy()
            }
          })
        } else {
          // hls.js itself says this browser can't do MSE-based HLS after all (rare) — last-resort
          // fallback to a plain <video src>, same as the native-HLS and VOD paths below.
          video.src = src
        }
      } else {
        // VOD, or a browser (Safari) with native HLS support — see supportsNativeHls().
        video.src = src
      }
    }

    const wait = isLive && opened.current ? LIVE_ZAP_DELAY_MS : 0
    opened.current = true
    const openTimer = setTimeout(() => {
      if (isLive) markLiveOpen()
      setup()
    }, wait)

    return () => {
      cancelled = true
      clearTimeout(openTimer)
      video.removeEventListener('loadedmetadata', onLoadedMetadata)
      video.removeEventListener('timeupdate', onTimeUpdate)
      video.removeEventListener('durationchange', onDurationChange)
      video.removeEventListener('progress', onDownloadProgress)
      video.removeEventListener('waiting', onWaiting)
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('canplay', onCanPlay)
      video.removeEventListener('error', onVideoError)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('volumechange', onVolumeChange)
      video.removeEventListener('ended', onVideoEnded)
      if (volumeSaveTimeout.current) clearTimeout(volumeSaveTimeout.current)
      hlsRef.current = null
      hls?.destroy()
      // Solta o video de verdade. Sem isto, sair do player deixava o <video> baixando em segundo plano ate o navegador
      // descartar o elemento — e cada conexao aberta conta no limite de telas do provedor: depois de assistir e sair
      // algumas vezes ele passava a recusar tudo (HTTP 403, "sua conta ja esta tocando em outro aparelho") sem ninguem
      // assistindo (app do Windows do Christian, 09/10). removeAttribute + load() cancela o pedido em andamento.
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, isHls, retryToken, hlsJsFastLive])
}
