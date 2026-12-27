// App do Windows: uma janela do WebView2 (o motor do Edge) abrindo o site publicado, como o APK faz no Android
// (plano de apps, 08/10). Cada deploy chega no app sozinho; o instalador so muda quando a parte nativa mudar.
pub mod direto;

use std::collections::HashMap;
use std::io::Read;
use std::time::Duration;

#[derive(serde::Serialize)]
struct HttpReply {
  status: u16,
  #[serde(rename = "type")]
  content_type: String,
  body: String,
  headers: String,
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
  let headers = res.headers_names().iter().filter_map(|n| res.header(n).map(|v| format!("{n}: {v}"))).collect::<Vec<_>>().join(" | ");
  let content_type = res.header("content-type").unwrap_or("").to_string();
  let mut buf = Vec::new();
  res.into_reader().take(200_000).read_to_end(&mut buf).map_err(|e| e.to_string())?;
  Ok(HttpReply { status, content_type, body: String::from_utf8_lossy(&buf).into_owned(), headers })
}

// Video direto (ver direto.rs): sobe o servidor local e registra o servidor da conta; devolve a porta e o token.
#[derive(serde::Serialize)]
struct DiretoInfo {
  porta: u16,
  token: String,
}

#[tauri::command]
fn direto_iniciar(base: String) -> Result<DiretoInfo, String> {
  direto::iniciar(&base).map(|(porta, token)| DiretoInfo { porta, token })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .invoke_handler(tauri::generate_handler![http_get, direto_iniciar])
    .run(tauri::generate_context!())
    .expect("erro ao abrir o PedreiraFlix");
}
