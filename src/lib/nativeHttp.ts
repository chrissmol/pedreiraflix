import { Capacitor, CapacitorHttp } from '@capacitor/core'

// GET feito pelo proprio aparelho, sem passar pelo Worker: HTTP nativo do Android (APK) ou comando do app do
// Windows (src-tauri). Serve ao Diagnostico para separar "o provedor recusa o Worker da Cloudflare" de "recusa
// tudo". No navegador devolve null: pagina https nao pode chamar o provedor http (conteudo misto).
export interface NativeReply {
  status: number
  type: string
  body: string
}

type TauriWindow = Window & { __TAURI_INTERNALS__?: { invoke(cmd: string, args: unknown): Promise<NativeReply> } }

export const canNativeGet = () => Capacitor.isNativePlatform() || !!(window as TauriWindow).__TAURI_INTERNALS__

export async function nativeGet(url: string, headers: Record<string, string>): Promise<NativeReply | null> {
  const tauri = (window as TauriWindow).__TAURI_INTERNALS__
  if (tauri) return tauri.invoke('http_get', { url, headers })
  if (!Capacitor.isNativePlatform()) return null
  const r = await CapacitorHttp.get({ url, headers, responseType: 'text', connectTimeout: 15000, readTimeout: 20000 })
  const type = Object.entries(r.headers || {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || ''
  return { status: r.status, type, body: typeof r.data === 'string' ? r.data : JSON.stringify(r.data) }
}
