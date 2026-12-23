import { useAppLockStore } from '../store/appLock'
import { useProfilesStore } from '../store/profiles'

/** PIN nunca fica em texto: guarda-se `p1:sal:hash` (PBKDF2-SHA256). Isso vale para o PIN do app e o do perfil, que
 * tambem sincroniza entre aparelhos. shortcut: um PIN de 4 digitos tem so 10 mil combinacoes, entao o hash so impede
 * ler o PIN direto do armazenamento/nuvem; quem tiver o hash ainda consegue forcar. Trocar por segredo no servidor se
 * isso virar requisito. */
const enc = new TextEncoder()
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')

async function derive(pin: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 50000 }, key, 256)
  return hex(bits)
}

/** PIN guardado em texto por versoes anteriores. */
export const isLegacyPin = (stored?: string) => Boolean(stored && /^\d{4}$/.test(stored))

export async function hashPin(pin: string, salt = hex(crypto.getRandomValues(new Uint8Array(8)).buffer)): Promise<string> {
  return `p1:${salt}:${await derive(pin, salt)}`
}

export async function checkPin(pin: string, stored?: string): Promise<boolean> {
  if (!stored) return false
  if (isLegacyPin(stored)) return pin === stored
  const [version, salt, hash] = stored.split(':')
  return version === 'p1' && Boolean(salt) && (await derive(pin, salt)) === hash
}

/** Converte PINs em texto (do aparelho ou chegados pela sincronizacao de aparelhos antigos) em hash. O sal e fixo por
 * perfil, para dois aparelhos gerarem o mesmo hash e nao ficarem trocando o PIN um do outro. */
async function migrateLegacy() {
  const app = useAppLockStore.getState()
  if (isLegacyPin(app.pin)) {
    const hashed = await hashPin(app.pin!, 'app')
    if (useAppLockStore.getState().pin === app.pin) useAppLockStore.setState({ pin: hashed })
  }
  const { byAccount, setPin } = useProfilesStore.getState()
  for (const [accId, account] of Object.entries(byAccount)) {
    for (const p of account.profiles) {
      if (!isLegacyPin(p.pin)) continue
      const hashed = await hashPin(p.pin!, p.syncId ?? p.id)
      const now = useProfilesStore.getState().byAccount[accId]?.profiles.find((x) => x.id === p.id)
      if (now?.pin === p.pin) setPin(accId, p.id, hashed)
    }
  }
}

export function installPinMigration() {
  if (!crypto?.subtle) return
  const run = () => void migrateLegacy().catch(() => {})
  useProfilesStore.subscribe(run)
  run()
}
