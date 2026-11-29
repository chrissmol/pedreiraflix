import { useEffect } from 'react'
import { syncKey } from '../components/LibrarySync'
import { useAuthStore } from '../store/auth'

// Telas que este app tem tocando na conta (/api/telas, worker/telas.js). O active_cons do provedor demora a soltar
// conexao antiga e mostrava "3 telas em uso" sem ninguem assistindo; o que o app sabe de verdade vem daqui.
const BEAT_MS = 30_000

/** Telas do app agora (todos os aparelhos); null = nao deu para saber (offline, M3U, sem D1). */
let own: number | null = null
export const ownScreens = () => own

export async function refreshOwnScreens(): Promise<void> {
  const creds = useAuthStore.getState().credentials
  const key = creds && (await syncKey(creds))
  if (!key) return void (own = null)
  try {
    const res = await fetch('/api/telas', { headers: { 'x-sync-key': key }, cache: 'no-store' })
    own = res.ok ? ((await res.json()) as { n: number }).n : null
  } catch {
    own = null
  }
}

const device = () => crypto.randomUUID()

/** Avisa que este player (n quadros) esta tocando, a cada 30 s; ao sair avisa que parou (o prazo de 90 s cobre aba
 * fechada de repente). Cada player e uma conexao no provedor, entao cada um e um "aparelho" proprio. */
export function useScreenBeat(n: number) {
  useEffect(() => {
    if (n <= 0) return
    let stopped = false
    const id = device()
    let key: string | null = null
    const send = (count: number, keepalive = false) => {
      if (!key) return
      fetch('/api/telas', { method: 'POST', headers: { 'x-sync-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ d: id, n: count }), keepalive }).catch(() => {})
    }
    const stop = () => send(0, true)
    const creds = useAuthStore.getState().credentials
    void (creds ? syncKey(creds) : Promise.resolve(null)).then((k) => {
      if (stopped || !k) return
      key = k
      send(n)
    })
    const timer = setInterval(() => send(n), BEAT_MS)
    window.addEventListener('pagehide', stop)
    return () => {
      stopped = true
      clearInterval(timer)
      window.removeEventListener('pagehide', stop)
      stop()
    }
  }, [n])
}
