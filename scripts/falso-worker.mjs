// "Worker" falso das provas do video direto (APK e Windows): serve o site (dist/) e devolve 403 a toda a API,
// como a producao ve o provedor. `apiHits` guarda o que chegou a /api/.
import { createReadStream, existsSync, statSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { extname, join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
export const apiHits = []
const tipos = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.woff2': 'font/woff2' }

// tls: { key, cert } serve em https; csp: cabecalho Content-Security-Policy a repetir (o da producao).
export function iniciarFalsoWorker(host, { tls, csp } = {}) {
  const criar = tls ? (f) => https.createServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, f) : (f) => http.createServer(f)
  criar((req, res) => {
      const u = new URL(req.url, 'http://x')
      if (u.pathname.startsWith('/api/')) {
        apiHits.push(`${u.pathname}${u.pathname === '/api/stream' ? '?url=' + (u.searchParams.get('url') || u.searchParams.get('p') || '') : ''}`)
        res.writeHead(403, { 'content-type': 'text/html', 'x-diag': 'direto=403;relay=403' })
        return res.end('<html><head><title>403 Forbidden</title></head></html>')
      }
      let f = join(ROOT, 'dist', u.pathname === '/' ? 'index.html' : u.pathname)
      if (!existsSync(f) || statSync(f).isDirectory()) f = join(ROOT, 'dist/index.html')
      res.writeHead(200, { 'content-type': tipos[extname(f)] || 'application/octet-stream', ...(csp ? { 'content-security-policy': csp } : {}) })
      createReadStream(f).pipe(res)
    }).listen(5173, host)
}
