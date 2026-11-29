// Telas (players abertos) que ESTE app tem na conta, por aparelho. O `active_cons` do provedor demora a soltar
// conexao antiga e mostrava "3 telas em uso" sem ninguem assistindo (Chris, 29/11). Cada player manda um sinal a cada
// ~30 s com quantos quadros toca (n); sem sinal por TTL_MS a linha some sozinha, entao aba fechada/TV desligada nao
// fica presa. A chave e a mesma de /api/sync (hash do login). Mesmo esquema do pareamento: memoria (dev) ou D1.
export const TTL_MS = 90_000
const KEY = /^[0-9a-f]{64}$/
const DEVICE = /^[0-9a-z-]{8,64}$/

export function memoryStore() {
  const rows = new Map() // `${key}|${device}` -> { key, n, at }
  return {
    async beat(key, device, n, now) {
      for (const [id, r] of rows) if (r.at + TTL_MS <= now) rows.delete(id)
      if (n > 0) rows.set(`${key}|${device}`, { key, n, at: now })
      else rows.delete(`${key}|${device}`)
    },
    async total(key, now) {
      return [...rows.values()].filter((r) => r.key === key && r.at + TTL_MS > now).reduce((s, r) => s + r.n, 0)
    },
  }
}

export function d1Store(db) {
  let ready
  const table = () =>
    (ready ??= db
      .prepare('CREATE TABLE IF NOT EXISTS telas (key TEXT NOT NULL, device TEXT NOT NULL, n INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (key, device))')
      .run()
      .catch((err) => {
        ready = undefined
        throw err
      }))
  return {
    async beat(key, device, n, now) {
      await table()
      await db.prepare('DELETE FROM telas WHERE at <= ?').bind(now - TTL_MS).run()
      if (n > 0) {
        await db.prepare('INSERT INTO telas (key, device, n, at) VALUES (?, ?, ?, ?) ON CONFLICT(key, device) DO UPDATE SET n = excluded.n, at = excluded.at').bind(key, device, n, now).run()
      } else {
        await db.prepare('DELETE FROM telas WHERE key = ? AND device = ?').bind(key, device).run()
      }
    },
    async total(key, now) {
      await table()
      const row = await db.prepare('SELECT COALESCE(SUM(n), 0) AS t FROM telas WHERE key = ? AND at > ?').bind(key, now - TTL_MS).first()
      return Number(row?.t ?? 0)
    },
  }
}

/** GET -> { n } (telas do app agora). POST { d: aparelho, n: quadros tocando; 0 = parou } -> 204. */
export async function telas(request, store, now = Date.now()) {
  const key = request.headers.get('x-sync-key') || ''
  if (!KEY.test(key)) return new Response('invalid key', { status: 400 })
  if (request.method === 'GET') return Response.json({ n: await store.total(key, now) }, { headers: { 'cache-control': 'no-store' } })
  let body
  try {
    body = JSON.parse(await request.text())
  } catch {
    return new Response('invalid json', { status: 400 })
  }
  const n = Number(body?.n)
  if (!DEVICE.test(String(body?.d)) || !Number.isInteger(n) || n < 0 || n > 8) return new Response('invalid body', { status: 400 })
  await store.beat(key, body.d, n, now)
  return new Response(null, { status: 204 })
}
