// App do Windows: uma janela do WebView2 (o motor do Edge) abrindo o site publicado, como o APK faz no Android
// (plano de apps, 08/10). Cada deploy chega no app sozinho; o instalador so muda quando a parte nativa mudar.
use std::collections::HashMap;
use std::io::Read;
use std::time::Duration;

#[derive(serde::Serialize)]
struct HttpReply {
  status: u16,
  #[serde(rename = "type")]
  content_type: String,
  body: String,
}

// Diagnostico: GET feito pelo proprio PC, sem o Worker da Cloudflare (so le o comeco do corpo).
#[tauri::command]
fn http_get(url: String, headers: HashMap<String, String>) -> Result<HttpReply, String> {
  if !(url.starts_with("http://") || url.starts_with("https://")) {
    return Err("so http(s)".into());
  }
  let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(20)).build();
  let mut req = agent.get(&url);
  for (k, v) in &headers {
    req = req.set(k, v);
  }
  let res = match req.call() {
    Ok(r) => r,
    Err(ureq::Error::Status(_, r)) => r, // 4xx/5xx tambem sao resposta
    Err(e) => return Err(e.to_string()),
  };
  let status = res.status();
  let content_type = res.header("content-type").unwrap_or("").to_string();
  let mut buf = Vec::new();
  res.into_reader().take(200_000).read_to_end(&mut buf).map_err(|e| e.to_string())?;
  Ok(HttpReply { status, content_type, body: String::from_utf8_lossy(&buf).into_owned() })
}


// Proxy de video no proprio PC (127.0.0.1:38517): o provedor barra o IP do Worker da Cloudflare mas aceita o do PC.
// A pagina https do app nao pode pedir http do provedor (conteudo misto, sem CORS), mas pode pedir ao proprio PC.
// GET /s?url=ENDERECO repete o pedido pelo IP do PC e reescreve listas .m3u8 para os trechos voltarem por aqui.
// Mesmo contrato do ProxyLocal.java do APK.
mod proxy_local {
  use std::io::{BufRead, BufReader, Read, Write};
  use std::net::{IpAddr, TcpListener, TcpStream, ToSocketAddrs};
  use std::time::Duration;

  const PORTA: u16 = 38517;

  pub fn iniciar() {
    let Ok(l) = TcpListener::bind(("127.0.0.1", PORTA)) else { return }; // porta ocupada: o app segue pelo Worker
    std::thread::spawn(move || {
      for c in l.incoming().flatten() {
        std::thread::spawn(move || {
          let _ = atender(c);
        });
      }
    });
  }

  fn decodificar(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
      if b[i] == b'%' && i + 2 < b.len() {
        if let Some(Ok(v)) = s.get(i + 1..i + 3).map(|h| u8::from_str_radix(h, 16)) {
          out.push(v);
          i += 3;
          continue;
        }
      }
      out.push(if b[i] == b'+' { b' ' } else { b[i] });
      i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
  }

  fn codificar(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
      if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
        o.push(b as char);
      } else {
        o.push_str(&format!("%{:02X}", b));
      }
    }
    o
  }

  /// So http(s) para enderecos publicos: o proxy nunca alcanca a rede local nem o proprio PC.
  fn permitido(u: &str) -> bool {
    let (https, resto) = if let Some(r) = u.strip_prefix("http://") { (false, r) } else if let Some(r) = u.strip_prefix("https://") { (true, r) } else { return false };
    let host_porta = resto.split(['/', '?', '#']).next().unwrap_or("");
    let host_porta = host_porta.rsplit('@').next().unwrap_or("");
    if host_porta.is_empty() {
      return false;
    }
    let alvo = if host_porta.contains(':') && !host_porta.starts_with('[') { host_porta.to_string() } else { format!("{}:{}", host_porta, if https { 443 } else { 80 }) };
    let Ok(ips) = alvo.to_socket_addrs() else { return false };
    let mut algum = false;
    for a in ips {
      algum = true;
      let ruim = match a.ip() {
        IpAddr::V4(v) => v.is_loopback() || v.is_private() || v.is_link_local() || v.is_unspecified() || v.is_broadcast(),
        IpAddr::V6(v) => v.is_loopback() || v.is_unspecified() || (v.segments()[0] & 0xfe00) == 0xfc00 || (v.segments()[0] & 0xffc0) == 0xfe80,
      };
      if ruim {
        return false;
      }
    }
    algum
  }

  // Resolve ref contra base (so http/https; cobre absoluto, "/caminho", "//host" e relativo com ../).
  fn resolver(base: &str, r: &str) -> String {
    if r.starts_with("http://") || r.starts_with("https://") {
      return r.to_string();
    }
    let esq_fim = base.find("://").map(|i| i + 3).unwrap_or(0);
    let esquema = &base[..esq_fim];
    let resto = &base[esq_fim..];
    let host_fim = resto.find('/').unwrap_or(resto.len());
    let (host, caminho) = (&resto[..host_fim], &resto[host_fim..]);
    if let Some(r) = r.strip_prefix("//") {
      return format!("{}{}", esquema, r);
    }
    if r.starts_with('/') {
      return format!("{}{}{}", esquema, host, r);
    }
    let caminho = caminho.split(['?', '#']).next().unwrap_or("");
    let dir = &caminho[..caminho.rfind('/').map(|i| i + 1).unwrap_or(0)];
    let mut partes: Vec<&str> = dir.split('/').filter(|p| !p.is_empty()).collect();
    let (rel, consulta) = match r.find(['?', '#']) {
      Some(i) => (&r[..i], &r[i..]),
      None => (r, ""),
    };
    let mut final_: Vec<&str> = Vec::new();
    for p in rel.split('/') {
      match p {
        "." | "" => {}
        ".." => {
          partes.pop();
        }
        x => final_.push(x),
      }
    }
    partes.extend(final_);
    format!("{}{}/{}{}", esquema, host, partes.join("/"), consulta)
  }

  fn local(base: &str, r: &str) -> String {
    format!("http://127.0.0.1:{}/s?url={}", PORTA, codificar(&resolver(base, r)))
  }

  fn reescrever(texto: &str, base: &str) -> String {
    let mut o = String::new();
    for linha in texto.split('\n') {
      let t = linha.trim();
      if t.is_empty() {
        o.push_str(linha);
      } else if t.starts_with('#') {
        let mut resto = linha;
        while let Some(i) = resto.find("URI=\"") {
          let ini = i + 5;
          let Some(fim) = resto[ini..].find('"') else { break };
          o.push_str(&resto[..ini]);
          o.push_str(&local(base, &resto[ini..ini + fim]));
          resto = &resto[ini + fim..];
        }
        o.push_str(resto);
      } else {
        o.push_str(&local(base, t));
      }
      o.push('\n');
    }
    o
  }

  fn cabecalho(out: &mut TcpStream, status: u16, extra: &str) -> std::io::Result<()> {
    let nome = match status {
      200 => "OK",
      206 => "Partial Content",
      302 => "Found",
      _ => "Status",
    };
    write!(
      out,
      "HTTP/1.1 {} {}\r\naccess-control-allow-origin: *\r\naccess-control-allow-headers: range\r\naccess-control-expose-headers: content-range, content-length, accept-ranges\r\nconnection: close\r\n{}\r\n",
      status, nome, extra
    )
  }

  fn resposta(out: &mut TcpStream, status: u16, extra: &str, corpo: &[u8]) -> std::io::Result<()> {
    cabecalho(out, status, &format!("{}content-length: {}\r\n", extra, corpo.len()))?;
    out.write_all(corpo)
  }

  fn atender(mut c: TcpStream) -> std::io::Result<()> {
    c.set_read_timeout(Some(Duration::from_secs(60)))?;
    let mut leitor = BufReader::new(c.try_clone()?);
    let mut req = String::new();
    leitor.read_line(&mut req)?;
    let mut range: Option<String> = None;
    loop {
      let mut l = String::new();
      if leitor.read_line(&mut l)? == 0 || l.trim().is_empty() {
        break;
      }
      if l.to_ascii_lowercase().starts_with("range:") {
        range = Some(l[6..].trim().to_string());
      }
    }
    let p: Vec<&str> = req.split_whitespace().collect();
    if p.len() < 2 {
      return Ok(());
    }
    if p[0] == "OPTIONS" {
      return resposta(&mut c, 204, "", b"");
    }
    if p[1] == "/ping" {
      return resposta(&mut c, 200, "content-type: text/plain\r\n", b"pedreiraflix");
    }
    let Some(consulta) = p[1].strip_prefix("/s?") else { return resposta(&mut c, 404, "", b"") };
    let (mut alvo, mut nome) = (None, None);
    for par in consulta.split('&') {
      if let Some((k, v)) = par.split_once('=') {
        match k {
          "url" => alvo = Some(decodificar(v)),
          "filename" => nome = Some(decodificar(v)),
          _ => {}
        }
      }
    }
    let Some(alvo) = alvo.filter(|a| permitido(a)) else { return resposta(&mut c, 400, "", b"") };
    let agent = ureq::AgentBuilder::new().redirects(0).timeout_connect(Duration::from_secs(15)).timeout_read(Duration::from_secs(30)).build();
    let mut atual = alvo.clone();
    let mut res = None;
    for _ in 0..6 {
      let mut rq = agent.get(&atual).set("User-Agent", "Mozilla/5.0").set("Accept-Encoding", "identity");
      if let Some(r) = &range {
        rq = rq.set("Range", r);
      }
      let r = match rq.call() {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(_) => return resposta(&mut c, 502, "", b""),
      };
      if (300..400).contains(&r.status()) {
        if let Some(loc) = r.header("location") {
          let prox = resolver(&atual, loc);
          if !permitido(&prox) {
            return resposta(&mut c, 403, "", b"");
          }
          atual = prox;
          continue;
        }
      }
      res = Some(r);
      break;
    }
    let Some(res) = res else { return resposta(&mut c, 502, "", b"") };
    let status = res.status();
    let tipo = res.header("content-type").unwrap_or("").to_string();
    let lista = tipo.to_ascii_lowercase().contains("mpegurl") || atual.split(['?', '#']).next().unwrap_or("").ends_with(".m3u8");
    // Lista de canal que o provedor redireciona (endereco com token novo a cada pedido): devolve o redirecionamento
    // para o player recarregar o endereco final, senao cada recarga (~2 s) abriria uma sessao nova no provedor.
    if lista && status == 200 && atual != alvo {
      return resposta(&mut c, 302, &format!("location: {}\r\ncache-control: no-store\r\n", local(&atual, &atual)), b"");
    }
    if lista && status == 200 {
      let mut texto = String::new();
      res.into_reader().take(5_000_000).read_to_string(&mut texto)?;
      return resposta(&mut c, 200, "content-type: application/vnd.apple.mpegurl\r\ncache-control: no-store\r\n", reescrever(&texto, &atual).as_bytes());
    }
    let mut h = String::new();
    for k in ["content-type", "content-length", "content-range", "accept-ranges"] {
      if let Some(v) = res.header(k) {
        h.push_str(&format!("{}: {}\r\n", k, v));
      }
    }
    if let Some(n) = nome {
      h.push_str(&format!("content-disposition: attachment; filename=\"{}\"\r\n", n.replace(['\r', '\n', '"'], "_")));
    }
    cabecalho(&mut c, status, &h)?;
    let mut corpo = res.into_reader();
    let mut buf = [0u8; 16384];
    loop {
      let n = corpo.read(&mut buf)?;
      if n == 0 {
        break;
      }
      c.write_all(&buf[..n])?;
    }
    Ok(())
  }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  proxy_local::iniciar();
  tauri::Builder::default()
    .invoke_handler(tauri::generate_handler![http_get])
    .run(tauri::generate_context!())
    .expect("erro ao abrir o PedreiraFlix");
}
