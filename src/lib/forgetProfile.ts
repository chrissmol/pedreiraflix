import { useDownloadsStore } from '../store/downloads'
import { useLibraryStore } from '../store/library'
import { listDownloadMeta } from './offlineStore'

/** Tira os registros do perfil (chave `perfil` ou `perfil:...`) de um conjunto de tabelas. */
function without<T extends object>(state: T, profileId: string): Partial<T> {
  const out: Record<string, unknown> = {}
  for (const [name, table] of Object.entries(state)) {
    if (!table || typeof table !== 'object') continue
    out[name] = Object.fromEntries(Object.entries(table).filter(([key]) => key !== profileId && !key.startsWith(`${profileId}:`)))
  }
  return out as Partial<T>
}

/** Perfil excluido: apaga tudo que era so dele neste aparelho. Os videos baixados ficavam ocupando espaco sem nenhuma
 * tela que os mostrasse. */
export async function forgetProfile(profileId: string): Promise<void> {
  useLibraryStore.setState((s) => without(s, profileId))
  for (const d of await listDownloadMeta(profileId).catch(() => [])) await useDownloadsStore.getState().remove(profileId, d.key).catch(() => {})
  // Import tardio: junto com o app, a retrospectiva seria lida na abertura e uma copia velha poderia gravar por cima da nova.
  const stats = await import('../store/watchStats').catch(() => null)
  stats?.useWatchStats.setState((s) => without(s, profileId))
}
