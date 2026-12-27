const store = new Map<string, unknown>()
const inFlight = new Map<string, Promise<unknown>>()
// Quando cada entrada da memoria foi buscada: sem isto ela valia ate fechar o app (TV ligada o dia todo).
const stamps = new Map<string, number>()

// Persisted to IndexedDB — not localStorage, which was the previous choice here but is documented
// elsewhere in this codebase (offlineStore.ts) as one of the storage kinds iOS evicts under pressure for
// an installed home-screen PWA, without warning, once the app has been closed/killed for a while.
// IndexedDB isn't immune to that same eviction risk on iOS either, but it's the storage the platform
// actually intends for real persistence (localStorage was only ever a quick synchronous convenience), so
// it's the next lever worth pulling for "the catalog always reloads from scratch after not using the app
// for a bit" — a real, reported symptom that matches iOS killing a backgrounded PWA and, this codebase's
// own case, then not honoring the localStorage `navigator.storage.persist()` request. STALE_MS below is
// what keeps data from going stale across days, not the storage's own lifetime, so there's still no
// correctness reason to lose the cache on close; the goal is the same as before, just on sturdier ground.
const TTL_MS = 15 * 60 * 1000
// A persisted entry past TTL_MS but still under this age is "stale but usable": returned immediately
// while a fresh copy loads in the background (see `cached` below), instead of showing a spinner again
// for data that's still probably fine. Past this age it's dropped entirely — old enough that showing it
// even briefly would be more likely to confuse than help (e.g. a whole day-old catalog).
const STALE_MS = 24 * 60 * 60 * 1000
// Passado STALE_MS a copia guardada so serve de reserva: se o provedor recusar (403) mostra-se o catalogo velho em vez da
// tela de erro. Passado isto some de vez.
const KEEP_MS = 7 * 24 * 60 * 60 * 1000

// Cada conta guarda o proprio catalogo: trocar de conta e voltar nao recarrega tudo do zero.
// shortcut: entradas de uma conta que nunca mais e aberta so saem com "Limpar cache"/Sair; varrer o banco se pesar.
let scope = ''

/** A conta cujo catalogo `cached` le e grava (store/auth.ts chama a cada sessao nova). */
export function setCacheScope(accountKey: string) {
  scope = accountKey
}

const DB_NAME = 'pedreiraflix-cache'
const DB_VERSION = 1
const OBJECT_STORE = 'entries'

interface PersistedEntry<T> {
  key: string
  value: T
  ts: number
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(OBJECT_STORE)) req.result.createObjectStore(OBJECT_STORE, { keyPath: 'key' })
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function withStore<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OBJECT_STORE, mode)
    const request = fn(tx.objectStore(OBJECT_STORE))
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    tx.oncomplete = () => db.close()
  })
}

async function readPersisted<T>(key: string): Promise<{ value: T; isStale: boolean; ts: number; expired: boolean } | undefined> {
  try {
    const entry = await withStore<PersistedEntry<T> | undefined>('readonly', (s) => s.get(key))
    if (!entry) return undefined
    const age = Date.now() - entry.ts
    if (age > KEEP_MS) {
      withStore('readwrite', (s) => s.delete(key)).catch(() => {})
      return undefined
    }
    return { value: entry.value, isStale: age > TTL_MS, ts: entry.ts, expired: age > STALE_MS }
  } catch {
    // IndexedDB unavailable (private browsing on some browsers, disabled, etc.) — the in-memory cache
    // alone still works for the rest of this page's lifetime, it just won't survive a reload.
    return undefined
  }
}

async function writePersisted<T>(key: string, value: T): Promise<void> {
  try {
    await withStore('readwrite', (s) => s.put({ key, value, ts: Date.now() } satisfies PersistedEntry<T>))
  } catch {
    // Same as above — degrade to in-memory only.
  }
}

function refresh<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const promise = loader()
    .then((result) => {
      store.set(key, result)
      stamps.set(key, Date.now())
      writePersisted(key, result)
      inFlight.delete(key)
      return result
    })
    .catch((err) => {
      inFlight.delete(key)
      throw err
    })
  inFlight.set(key, promise)
  return promise
}

/** Stale-while-revalidate: a persisted entry older than TTL_MS but younger than STALE_MS is handed back
 * immediately (so a returning visit never blocks on a refetch) while a fresh copy loads in the
 * background and silently replaces the in-memory/persisted entry. This call's own caller still gets the
 * stale value — there's no subscriber list to push an update to an already-rendered page — but the next
 * `cached()` call for this key (next remount, next visit to the tab) picks up the refreshed data instead
 * of repeating the wait. */
export async function cached<T>(rawKey: string, loader: () => Promise<T>): Promise<T> {
  const key = `${scope}|${rawKey}`
  if (store.has(key)) {
    if (!inFlight.has(key) && Date.now() - (stamps.get(key) ?? 0) > TTL_MS) refresh(key, loader).catch(() => {})
    return store.get(key) as T
  }
  if (inFlight.has(key)) return inFlight.get(key) as Promise<T>

  // Marcado antes de ler o aparelho: duas telas pedindo a mesma lista ao mesmo tempo (Inicio e "Em alta") passavam as duas
  // por aqui e cada uma pedia ao provedor (medido: cada categoria saia duas vezes na 1a abertura).
  const first = readPersisted<T>(key).then((persisted) => {
    if (persisted === undefined) return refresh(key, loader)
    // Velha demais para mostrar de cara: tenta renovar e, se o provedor recusar, usa a velha em vez de dar erro.
    if (persisted.expired) return refresh(key, loader).catch(() => persisted.value)
    inFlight.delete(key)
    // `preload` pode ter trazido a mesma entrada enquanto isso: fica a que ja esta em uso.
    if (store.has(key)) return store.get(key) as T
    store.set(key, persisted.value)
    stamps.set(key, persisted.ts)
    if (persisted.isStale) refresh(key, loader).catch(() => {})
    return persisted.value
  })
  inFlight.set(key, first)
  return first
}

const preloads = new Map<string, Promise<void>>()

/** Traz do aparelho para a memoria, numa leitura so, tudo que comeca com `rawPrefix`. O catalogo tem centenas de categorias:
 * lidas uma a uma, a tela era refeita varias vezes no meio do caminho. Sem IndexedDB ou com erro, `cached` segue sozinho. */
export function preload(rawPrefix: string): Promise<void> {
  const prefix = `${scope}|${rawPrefix}`
  let running = preloads.get(prefix)
  if (!running) {
    running = withStore<PersistedEntry<unknown>[]>('readonly', (s) => s.getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`)))
      .then((entries) => {
        for (const { key, value, ts } of entries) {
          if (store.has(key) || Date.now() - ts > STALE_MS) continue
          store.set(key, value)
          stamps.set(key, ts)
        }
      })
      .catch(() => {})
    preloads.set(prefix, running)
  }
  return running
}

/** O que ja esta na memoria, sem esperar nada: a tela que volta (Voltar, trocar de menu) desenha pronta no primeiro
 * quadro. Nao renova o prazo: quem usa isto chama `cached` em seguida. */
export function peek<T>(rawKey: string): T | undefined {
  return store.get(`${scope}|${rawKey}`) as T | undefined
}

export function clearCache() {
  preloads.clear()
  store.clear()
  stamps.clear()
  inFlight.clear()
  withStore('readwrite', (s) => s.clear()).catch(() => {})
}

/** The "limpar cache" button's actual job: everything this app stores that can be fetched again — the
 * catalog (IndexedDB + memory), the service worker's app-shell CacheStorage, and the service worker
 * registration itself (main.tsx re-registers it on the next load, which re-runs the precache, so offline
 * mode comes back instead of being left without an app shell). Never touches login/profiles/favorites/
 * downloads/settings (localStorage + offlineStore.ts) — those are user data, not cache. Returns how many
 * bytes were freed; the caller reloads afterwards, since the page in memory still holds the old catalog. */
export async function clearAllCaches(): Promise<number> {
  let bytes = 0
  store.clear()
  stamps.clear()
  inFlight.clear()
  try {
    const entries = await withStore<PersistedEntry<unknown>[]>('readonly', (s) => s.getAll())
    bytes += entries.reduce((n, e) => n + JSON.stringify(e.value ?? '').length, 0)
  } catch {
    // sem IndexedDB: nada guardado para contar
  }
  await withStore('readwrite', (s) => s.clear()).catch(() => {})
  if ('caches' in window) {
    for (const key of await caches.keys()) {
      const cache = await caches.open(key)
      for (const req of await cache.keys()) {
        const res = await cache.match(req, { ignoreVary: true })
        bytes += (await res?.clone().blob().catch(() => null))?.size ?? 0
      }
      await caches.delete(key)
    }
  }
  if ('serviceWorker' in navigator) {
    const regs = await navigator.serviceWorker.getRegistrations().catch(() => [])
    await Promise.all(regs.map((r) => r.unregister()))
  }
  return bytes
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} MB`
}

/** Runs the cleanup, shows what was freed for a moment, then reloads. `say` receives the dialog message. */
export async function limparEAtualizar(say: (msg: string) => void): Promise<void> {
  say('Limpando…')
  let msg = 'Cache limpo. Recarregando…'
  try {
    msg = `Cache limpo: ${formatBytes(await clearAllCaches())} liberados. Recarregando…`
  } catch {
    // limpeza parcial: recarregar mesmo assim
  }
  say(msg)
  await new Promise((r) => setTimeout(r, 1200))
  window.location.reload()
}
