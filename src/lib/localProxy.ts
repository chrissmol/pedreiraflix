// Proxy de video dentro do aparelho (APK: ProxyLocal.java; Windows: src-tauri/src/lib.rs). O provedor barra o IP do
// Worker da Cloudflare mas aceita o do aparelho; a pagina https nao pode pedir http do provedor (conteudo misto,
// sem CORS), mas pode pedir ao proprio aparelho em 127.0.0.1. Fora de APK/Windows (site, TV Tizen) nao existe.
export const LOCAL_PROXY = 'http://127.0.0.1:38517'

let ativo = false

/** true depois que o proxy do aparelho respondeu ao /ping. */
export const localProxyAtivo = () => ativo

/** So para teste. */
export const marcarLocalProxy = (v: boolean) => {
  ativo = v
}

/** URL do pedido de video/lista pelo proxy do aparelho. */
export const localProxyUrl = (direct: string) => `${LOCAL_PROXY}/s?url=${encodeURIComponent(direct)}`

export async function startLocalProxy(): Promise<void> {
  try {
    const { canNativeGet } = await import('./nativeHttp.ts')
    if (!canNativeGet()) return
    for (let i = 0; i < 4 && !ativo; i++) {
      try {
        const r = await fetch(`${LOCAL_PROXY}/ping`, { signal: AbortSignal.timeout(1500) })
        ativo = r.ok && (await r.text()) === 'pedreiraflix'
      } catch {
        await new Promise((ok) => setTimeout(ok, 800))
      }
    }
  } catch {
    // sem plugin nativo: segue pelo Worker
  }
}
