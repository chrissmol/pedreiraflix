// Prova do servidor de video direto com o painel falso dos testes (e2e/mock-xtream.mjs, porta 8790): login nao e
// preciso aqui, so o caminho do video: redirecionamento ao vivo, lista HLS reescrita, Range/206 e as recusas.
// CI: .github/workflows/windows.yml sobe o painel e roda `cargo test -- --ignored`.
use std::io::{Read, Write};
use std::net::TcpStream;

fn get(porta: u16, caminho: &str, extra: &str) -> (String, Vec<u8>) {
  let mut s = TcpStream::connect(("127.0.0.1", porta)).unwrap();
  write!(s, "GET {caminho} HTTP/1.1\r\nHost: x\r\n{extra}\r\n").unwrap();
  let mut v = Vec::new();
  s.read_to_end(&mut v).unwrap();
  let i = v.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
  (String::from_utf8_lossy(&v[..i]).to_string(), v[i + 4..].to_vec())
}

fn enc(u: &str) -> String {
  u.bytes().map(|b| if b.is_ascii_alphanumeric() { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

#[test]
#[ignore = "precisa do painel falso na porta 8790"]
fn video_direto_com_painel_falso() {
  let (porta, token) = app_lib::direto::iniciar("http://127.0.0.1:8790").unwrap();
  let painel = "http://127.0.0.1:8790";
  let via = |u: &str| format!("/s?t={token}&url={}", enc(u));

  // Lista ao vivo (o painel redireciona e as listas apontam para /fixtures/...): volta reescrita, e um trecho toca.
  let _ = ureq::get(&format!("{painel}/__mock/live-redirect?on=1")).call().unwrap();
  let (h, b) = get(porta, &via(&format!("{painel}/live/demo/demo123/1.m3u8")), "");
  let lista = String::from_utf8(b).unwrap();
  assert!(h.starts_with("HTTP/1.1 200"), "{h}");
  let seg = lista.lines().find(|l| l.contains("seg")).expect("lista sem trecho").to_string();
  assert!(seg.starts_with(&format!("http://127.0.0.1:{porta}/s?t={token}&url=")), "{seg}");
  let (h, b) = get(porta, seg.strip_prefix(&format!("http://127.0.0.1:{porta}")).unwrap(), "");
  assert!(h.starts_with("HTTP/1.1 200") && b.len() > 1000, "{h}");
  // Recargas da lista pelo endereco original: uma sessao so no provedor.
  for _ in 0..4 {
    get(porta, &via(&format!("{painel}/live/demo/demo123/1.m3u8")), "");
  }
  let sessoes = ureq::get(&format!("{painel}/__mock/live-sessions")).call().unwrap().into_string().unwrap();
  assert!(sessoes.matches("1.m3u8").count() <= 2, "sessoes abertas: {sessoes}");

  // Filme com Range.
  let (h, b) = get(porta, &via(&format!("{painel}/movie/demo/demo123/1.mp4")), "Range: bytes=0-99\r\n");
  assert!(h.starts_with("HTTP/1.1 206") && b.len() == 100, "{h}");

  // Recusas: token errado, servidor de fora, pagina de outro site.
  assert!(get(porta, &format!("/s?t=zz&url={}", enc(painel)), "").0.starts_with("HTTP/1.1 403"));
  assert!(get(porta, &via("http://evil.test/x"), "").0.starts_with("HTTP/1.1 403"));
  assert!(get(porta, &via(&format!("{painel}/movie/demo/demo123/1.mp4")), "Origin: https://evil.test\r\n").0.starts_with("HTTP/1.1 403"));
}
