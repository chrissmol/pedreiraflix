// Video direto do PC ao provedor. O provedor devolve 403 ao Worker e ao relay (datacenter) mas aceita o IP do PC; a
// pagina (https) nao pode buscar http puro (conteudo misto + CORS). Este mini servidor so em 127.0.0.1 busca no
// provedor pela rede do PC e responde ao player com CORS: segue redirecionamentos, repassa Range/206, reescreve as
// listas HLS e transmite em fluxo. So aceita pedidos com o token da sessao (sorteado a cada abertura do app) e so
// para o servidor da conta (mais os enderecos que o proprio provedor indica em redirecionamentos e listas).
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use url::Url;

const MAX_REDIRECTS: usize = 6;
const MAX_LISTA: u64 = 5_000_000;
// PEDREIRAFLIX_SITE: so a prova do CI (scripts/provar-direto-windows.mjs) serve o site em outro endereco.
const SITE: &str = match option_env!("PEDREIRAFLIX_SITE") {
  Some(s) => s,
  None => "https://pedreiraflix.chrisouzamol.workers.dev",
};

struct Estado {
  porta: u16,
  token: String,
  permitidos: Mutex<HashSet<String>>,
  // Lista ao vivo que o provedor redireciona (token novo a cada pedido): lembra o destino final.
  finais: Mutex<HashMap<String, String>>,
}

static ESTADO: OnceLock<Estado> = OnceLock::new();

fn chave(u: &Url) -> Option<String> {
  Some(format!("{}:{}", u.host_str()?.to_lowercase(), u.port_or_known_default()?))
}

fn token() -> String {
  let mut b = [0u8; 16];
  getrandom::fill(&mut b).expect("sem fonte de numeros aleatorios");
  b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Sobe o servidor (uma vez) e registra o servidor da conta. Devolve (porta, token).
pub fn iniciar(base: &str) -> Result<(u16, String), String> {
  let url = Url::parse(base).map_err(|e| e.to_string())?;
  if !url.scheme().starts_with("http") {
    return Err("so http(s)".into());
  }
  if ESTADO.get().is_none() {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let porta = listener.local_addr().map_err(|e| e.to_string())?.port();
    let estado = Estado { porta, token: token(), permitidos: Mutex::new(HashSet::new()), finais: Mutex::new(HashMap::new()) };
    if ESTADO.set(estado).is_ok() {
      std::thread::spawn(move || {
        for conn in listener.incoming().flatten() {
          std::thread::spawn(move || {
            let _ = atender(conn);
          });
        }
      });
    }
  }
  let e = ESTADO.get().ok_or("servidor nao iniciou")?;
  e.permitidos.lock().unwrap().insert(chave(&url).ok_or("endereco sem host")?);
  Ok((e.porta, e.token.clone()))
}

fn texto(c: &mut TcpStream, status: u16, msg: &str) -> std::io::Result<()> {
  cabecalhos(c, status, &[("content-type", "text/plain".into()), ("content-length", msg.len().to_string())])?;
  c.write_all(msg.as_bytes())
}

fn cabecalhos(c: &mut TcpStream, status: u16, h: &[(&str, String)]) -> std::io::Result<()> {
  let razao = match status {
    200 => "OK",
    204 => "No Content",
    206 => "Partial Content",
    400 => "Bad Request",
    401 => "Unauthorized",
    403 => "Forbidden",
    404 => "Not Found",
    416 => "Range Not Satisfiable",
    _ if status >= 500 => "Error",
    _ => "Other",
  };
  let mut s = format!("HTTP/1.1 {status} {razao}\r\n");
  for (k, v) in h {
    s.push_str(&format!("{k}: {v}\r\n"));
  }
  s.push_str("access-control-allow-origin: *\r\naccess-control-allow-private-network: true\r\naccess-control-allow-headers: range\r\naccess-control-expose-headers: content-length, content-range, accept-ranges\r\ncache-control: no-store\r\nconnection: close\r\n\r\n");
  c.write_all(s.as_bytes())
}

fn atender(mut c: TcpStream) -> std::io::Result<()> {
  c.set_read_timeout(Some(Duration::from_secs(15)))?;
  let mut leitor = BufReader::new(c.try_clone()?);
  let mut linha = String::new();
  leitor.read_line(&mut linha)?;
  let mut p = linha.split_whitespace();
  let (metodo, alvo) = (p.next().unwrap_or(""), p.next().unwrap_or(""));
  let mut range = None;
  let mut origem = None;
  loop {
    let mut h = String::new();
    if leitor.read_line(&mut h)? == 0 || h.trim().is_empty() {
      break;
    }
    if let Some((k, v)) = h.split_once(':') {
      match k.trim().to_lowercase().as_str() {
        "range" => range = Some(v.trim().to_string()),
        "origin" => origem = Some(v.trim().to_string()),
        _ => {}
      }
    }
  }
  if metodo == "OPTIONS" {
    return cabecalhos(&mut c, 204, &[("content-length", "0".into())]);
  }
  let e = ESTADO.get().ok_or(std::io::ErrorKind::Other)?;
  let u = match Url::parse(&format!("http://127.0.0.1{alvo}")) {
    Ok(u) if metodo == "GET" && u.path() == "/s" => u,
    _ => return texto(&mut c, 404, "nao encontrado"),
  };
  let q: HashMap<_, _> = u.query_pairs().into_owned().collect();
  // Token errado ou pagina de outro site (o navegador do PC alcanca 127.0.0.1): recusa.
  if q.get("t") != Some(&e.token) || origem.as_deref().is_some_and(|o| o != SITE) {
    return texto(&mut c, 403, "token invalido");
  }
  let Some(inicial) = q.get("url").and_then(|x| Url::parse(x).ok()) else { return texto(&mut c, 400, "url invalida") };
  if !inicial.scheme().starts_with("http") || !chave(&inicial).is_some_and(|k| e.permitidos.lock().unwrap().contains(&k)) {
    return texto(&mut c, 403, "servidor nao permitido");
  }
  buscar(&mut c, e, inicial, range)
}

fn proxied(e: &Estado, base: &Url, r: &str) -> String {
  match base.join(r) {
    Ok(abs) => {
      if let Some(k) = chave(&abs) {
        e.permitidos.lock().unwrap().insert(k);
      }
      let q = url::form_urlencoded::Serializer::new(String::new()).append_pair("t", &e.token).append_pair("url", abs.as_str()).finish();
      format!("http://127.0.0.1:{}/s?{q}", e.porta)
    }
    Err(_) => r.to_string(),
  }
}

/// Todo endereco da lista (linhas e URI="...") volta pelo mesmo servidor, resolvido contra o endereco final.
fn reescrever(e: &Estado, texto: &str, base: &Url) -> String {
  texto
    .split('\n')
    .map(|linha| {
      let t = linha.trim();
      if t.is_empty() {
        linha.to_string()
      } else if t.starts_with('#') {
        let mut out = String::new();
        let mut resto = linha;
        while let Some(i) = resto.find("URI=\"") {
          let ini = i + 5;
          let Some(fim) = resto[ini..].find('"') else { break };
          out.push_str(&resto[..ini]);
          out.push_str(&proxied(e, base, &resto[ini..ini + fim]));
          resto = &resto[ini + fim..];
        }
        out.push_str(resto);
        out
      } else {
        proxied(e, base, t)
      }
    })
    .collect::<Vec<_>>()
    .join("\n")
}

fn buscar(c: &mut TcpStream, e: &Estado, inicial: Url, range: Option<String>) -> std::io::Result<()> {
  let agent = ureq::AgentBuilder::new().redirects(0).timeout_connect(Duration::from_secs(15)).timeout_read(Duration::from_secs(30)).build();
  let pedido = |url: &Url| {
    let mut r = agent.get(url.as_str()).set("User-Agent", "Mozilla/5.0").set("Accept-Encoding", "identity");
    if let Some(rg) = &range {
      r = r.set("Range", rg);
    }
    match r.call() {
      Ok(x) => Ok(x),
      Err(ureq::Error::Status(_, x)) => Ok(x), // 4xx/5xx tambem sao resposta
      Err(err) => Err(err.to_string()),
    }
  };
  let origem = inicial.to_string();
  let mut url = inicial.clone();
  let mut guardado = e.finais.lock().unwrap().get(&origem).and_then(|s| Url::parse(s).ok());
  if let Some(g) = &guardado {
    url = g.clone();
  }
  let mut redirecionou = false;
  let mut res = None;
  for i in 0..=MAX_REDIRECTS {
    let r = match pedido(&url) {
      Ok(r) => r,
      Err(m) => return texto(c, 502, &m),
    };
    if guardado.is_some() && i == 0 && r.status() >= 400 {
      // destino lembrado expirou: volta ao endereco original
      e.finais.lock().unwrap().remove(&origem);
      guardado = None;
      url = inicial.clone();
      continue;
    }
    if matches!(r.status(), 301 | 302 | 303 | 307 | 308) {
      let Some(prox) = r.header("location").and_then(|l| url.join(l).ok()).filter(|u| u.scheme().starts_with("http")) else { return texto(c, 502, "redirecionamento invalido") };
      if let Some(k) = chave(&prox) {
        e.permitidos.lock().unwrap().insert(k);
      }
      url = prox;
      redirecionou = true;
      continue;
    }
    res = Some(r);
    break;
  }
  let Some(r) = res else { return texto(c, 502, "redirecionamentos demais") };
  if redirecionou {
    e.finais.lock().unwrap().insert(origem, url.to_string());
  }
  let status = r.status();
  let tipo = r.header("content-type").unwrap_or("").to_string();
  if status < 400 && (tipo.to_lowercase().contains("mpegurl") || url.path().ends_with(".m3u8")) {
    let mut buf = Vec::new();
    r.into_reader().take(MAX_LISTA).read_to_end(&mut buf)?;
    let lista = reescrever(e, &String::from_utf8_lossy(&buf), &url);
    cabecalhos(c, status, &[("content-type", "application/vnd.apple.mpegurl".into()), ("content-length", lista.len().to_string())])?;
    return c.write_all(lista.as_bytes());
  }
  let mut h: Vec<(&str, String)> = Vec::new();
  for nome in ["content-type", "content-length", "content-range", "accept-ranges"] {
    if let Some(v) = r.header(nome) {
      h.push((nome, v.to_string()));
    }
  }
  cabecalhos(c, status, &h)?;
  std::io::copy(&mut r.into_reader(), c).map(|_| ())
}

#[cfg(test)]
mod testes {
  use super::*;

  #[test]
  fn reescreve_linhas_e_uri() {
    let (porta, token) = iniciar("http://painel.test:80").unwrap();
    let e = ESTADO.get().unwrap();
    let base = Url::parse("http://cdn.test/live/x/index.m3u8").unwrap();
    let out = reescrever(e, "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"k.key\"\n#EXTINF:2,\nseg1.ts\n", &base);
    assert!(out.contains(&format!("URI=\"http://127.0.0.1:{porta}/s?t={token}&url=http%3A%2F%2Fcdn.test%2Flive%2Fx%2Fk.key\"")), "{out}");
    assert!(out.contains("url=http%3A%2F%2Fcdn.test%2Flive%2Fx%2Fseg1.ts"), "{out}");
    assert!(e.permitidos.lock().unwrap().contains("cdn.test:80"));
  }
}
