import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core'

// GET feito pelo proprio aparelho, sem passar pelo Worker: HTTP nativo do Android (APK) ou comando do app do
// Windows (src-tauri). Serve ao Diagnostico para separar "o provedor recusa o Worker da Cloudflare" de "recusa
// tudo". No navegador devolve null: pagina https nao pode chamar o provedor http (conteudo misto).
export interface NativeReply {
  status: number
  type: string
  body: string
  /** Cabecalhos da resposta ("nome: valor | ..."), para ver quem recusou (nginx, Cloudflare...). */
  headers?: string
}

type TauriWindow = Window & { __TAURI_INTERNALS__?: { invoke(cmd: string, args: unknown): Promise<NativeReply> } }

export const canNativeGet = () => Capacitor.isNativePlatform() || !!(window as TauriWindow).__TAURI_INTERNALS__

export async function nativeGet(url: string, headers: Record<string, string>): Promise<NativeReply | null> {
  const tauri = (window as TauriWindow).__TAURI_INTERNALS__
  if (tauri) return tauri.invoke('http_get', { url, headers })
  if (!Capacitor.isNativePlatform()) return null
  const r = await CapacitorHttp.get({ url, headers, responseType: 'text', connectTimeout: 15000, readTimeout: 20000 })
  const type = Object.entries(r.headers || {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || ''
  return { status: r.status, type, body: typeof r.data === 'string' ? r.data : JSON.stringify(r.data), headers: Object.entries(r.headers || {}).map(([k, v]) => `${k}: ${v}`).join(' | ') }
}

// Video direto: o provedor devolve 403 ao Worker, mas aceita o IP do aparelho. No APK (plugin "Direto", APK novo) a
// WebView responde a "/api/stream?url=..." no lugar do Worker; no Windows (comando direto_iniciar, instalador novo) um
// servidor so em 127.0.0.1 faz o mesmo, com token. Devolve o inicio da URL a que se junta o endereco do video
// (encodeURIComponent), ou null onde nao ha (navegador, APK e instalador antigos): ai o video segue pelo Worker.
const diretoApk = Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('Direto') ? registerPlugin<{ permitir(a: { base: string }): Promise<{ ok: boolean }> }>('Direto') : null

export async function prepararMidiaDireta(base: string): Promise<string | null> {
  try {
    const tauri = (window as TauriWindow).__TAURI_INTERNALS__
    if (tauri) {
      const r = (await tauri.invoke('direto_iniciar', { base })) as unknown as { porta: number; token: string }
      return `http://127.0.0.1:${r.porta}/s?t=${r.token}&url=`
    }
    if (diretoApk && (await diretoApk.permitir({ base })).ok) return '/api/stream?url='
  } catch {
    // comando/plugin que este app ainda nao tem
  }
  return null
}
