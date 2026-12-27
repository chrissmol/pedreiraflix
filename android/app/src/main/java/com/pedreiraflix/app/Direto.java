package com.pedreiraflix.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Video direto do aparelho ao provedor. O provedor devolve 403 ao Worker e ao relay (datacenter) mas aceita o IP do
 * aparelho; o site (https) nao pode buscar http puro (conteudo misto + CORS). Aqui a WebView pede
 * "/api/stream?url=..." ao proprio site e esta classe responde no lugar do Worker: busca no provedor pela rede do
 * aparelho, segue redirecionamentos, repassa Range/206, reescreve as listas HLS e transmite em fluxo.
 * Sem porta aberta: nada fora da WebView do app alcanca isto.
 */
final class Direto {
    private static final Pattern URI_ATTR = Pattern.compile("URI=\"([^\"]+)\"");
    private static final int MAX_REDIRECTS = 6;
    private static final int MAX_LISTA = 5_000_000;
    // Servidores aceitos (host:porta): o da conta (JS registra no login) e os que o proprio provedor indica em
    // redirecionamentos e listas. Qualquer outro pedido segue para o Worker (null).
    static final Set<String> permitidos = ConcurrentHashMap.newKeySet();
    // Lista ao vivo que o provedor redireciona (token novo a cada pedido): lembra o destino final para as recargas
    // seguintes nao abrirem uma sessao nova (uma tela) no provedor a cada ~2 s.
    private static final Map<String, String> finais = new ConcurrentHashMap<>();

    private Direto() {}

    static String chave(URL u) {
        int porta = u.getPort() != -1 ? u.getPort() : u.getDefaultPort();
        return u.getHost().toLowerCase(Locale.ROOT) + ":" + porta;
    }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("direto", Context.MODE_PRIVATE);
    }

    /** Servidores de contas ja registradas valem desde o primeiro pedido depois de reabrir o app. */
    static void carregar(Context c) {
        permitidos.addAll(prefs(c).getStringSet("contas", new java.util.HashSet<String>()));
    }

    static boolean permitir(Context c, String base) {
        try {
            URL u = new URL(base);
            if (!u.getProtocol().startsWith("http")) return false;
            String k = chave(u);
            permitidos.add(k);
            Set<String> contas = new java.util.HashSet<>(prefs(c).getStringSet("contas", new java.util.HashSet<String>()));
            if (contas.add(k)) prefs(c).edit().putStringSet("contas", contas).apply();
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    /** null = nao e conosco (o Worker responde como sempre). */
    static WebResourceResponse tratar(WebResourceRequest req) {
        Uri page = req.getUrl();
        if (!"GET".equals(req.getMethod()) || !"/api/stream".equals(page.getPath())) return null;
        if (page.getQueryParameter("s") != null || page.getQueryParameter("download") != null || page.getQueryParameter("raw") != null) return null;
        String alvo = page.getQueryParameter("url");
        if (alvo == null) return null;
        try {
            URL inicial = new URL(alvo);
            if (!inicial.getProtocol().startsWith("http") || !permitidos.contains(chave(inicial))) return null;
            return buscar(inicial, req.getRequestHeaders().get("Range"));
        } catch (IOException e) {
            return erro(502, "direct fetch failed");
        } catch (RuntimeException e) { // nunca derruba o app: a excecao aqui mataria o processo
            return erro(500, "direct internal error: " + e);
        }
    }

    private static WebResourceResponse erro(int status, String msg) {
        Map<String, String> h = new HashMap<>();
        h.put("x-direto", "erro");
        return new WebResourceResponse("text/plain", "utf-8", status, "Error", h, new ByteArrayInputStream(msg.getBytes(StandardCharsets.UTF_8)));
    }

    private static HttpURLConnection abrir(URL url, String range) throws IOException {
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        c.setInstanceFollowRedirects(false);
        c.setConnectTimeout(15_000);
        c.setReadTimeout(30_000);
        c.setRequestProperty("User-Agent", "Mozilla/5.0");
        c.setRequestProperty("Accept-Encoding", "identity"); // bytes do Range tem de bater com o arquivo
        if (range != null) c.setRequestProperty("Range", range);
        return c;
    }

    private static WebResourceResponse buscar(URL inicial, String range) throws IOException {
        String origem = inicial.toString();
        URL url = inicial;
        String guardado = finais.get(origem);
        if (guardado != null) url = new URL(guardado);
        HttpURLConnection c = null;
        boolean redirecionou = false;
        for (int i = 0; i <= MAX_REDIRECTS; i++) {
            c = abrir(url, range);
            int code = c.getResponseCode();
            if (guardado != null && code >= 400 && i == 0) { // destino lembrado expirou: volta ao endereco original
                c.disconnect();
                finais.remove(origem);
                guardado = null;
                url = inicial;
                continue;
            }
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = c.getHeaderField("Location");
                c.disconnect();
                if (loc == null || i == MAX_REDIRECTS) return erro(502, "bad redirect");
                url = new URL(url, loc);
                if (!url.getProtocol().startsWith("http")) return erro(502, "bad redirect");
                permitidos.add(chave(url));
                redirecionou = true;
                continue;
            }
            break;
        }
        if (redirecionou) finais.put(origem, url.toString());
        int status = c.getResponseCode();
        String tipo = c.getContentType() == null ? "" : c.getContentType();
        String caminho = url.getPath() == null ? "" : url.getPath();
        InputStream corpo = status >= 400 ? c.getErrorStream() : c.getInputStream();
        if (corpo == null) corpo = new ByteArrayInputStream(new byte[0]);
        Map<String, String> h = new HashMap<>();
        if (tipo.toLowerCase(Locale.ROOT).contains("mpegurl") || caminho.endsWith(".m3u8")) {
            if (status >= 400) return new WebResourceResponse(mime(tipo), null, status, "Error", h, corpo);
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] b = new byte[8192];
            int n;
            while ((n = corpo.read(b)) > 0 && buf.size() < MAX_LISTA) buf.write(b, 0, n);
            corpo.close();
            c.disconnect();
            byte[] lista = reescrever(new String(buf.toByteArray(), StandardCharsets.UTF_8), url).getBytes(StandardCharsets.UTF_8);
            return new WebResourceResponse("application/vnd.apple.mpegurl", "utf-8", status, "OK", h, new ByteArrayInputStream(lista));
        }
        for (String nome : new String[] {"Content-Length", "Content-Range", "Accept-Ranges"}) {
            String v = c.getHeaderField(nome);
            if (v != null) h.put(nome, v);
        }
        return new WebResourceResponse(mime(tipo), null, status, status == 206 ? "Partial Content" : status >= 400 ? "Error" : "OK", h, corpo);
    }

    private static String mime(String tipo) {
        String m = tipo.split(";")[0].trim();
        return m.isEmpty() ? "application/octet-stream" : m;
    }

    static String proxied(String ref, URL base) {
        try {
            URL abs = new URL(base, ref);
            permitidos.add(chave(abs));
            return "/api/stream?url=" + Uri.encode(abs.toString());
        } catch (IOException e) {
            return ref;
        }
    }

    /** Todo endereco da lista (linhas e URI="...") volta pela mesma rota, ja resolvido contra o endereco final. */
    static String reescrever(String texto, URL base) {
        StringBuilder out = new StringBuilder();
        for (String linha : texto.split("\n", -1)) {
            String t = linha.trim();
            if (t.isEmpty()) {
                out.append(linha);
            } else if (t.startsWith("#")) {
                Matcher m = URI_ATTR.matcher(linha);
                StringBuffer sb = new StringBuffer();
                while (m.find()) m.appendReplacement(sb, Matcher.quoteReplacement("URI=\"" + proxied(m.group(1), base) + "\""));
                m.appendTail(sb);
                out.append(sb);
            } else {
                out.append(proxied(t, base));
            }
            out.append('\n');
        }
        out.setLength(Math.max(0, out.length() - 1));
        return out.toString();
    }
}
