package com.pedreiraflix.app;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Proxy de video dentro do proprio aparelho (127.0.0.1:PORTA). O provedor barra o IP do Worker da Cloudflare mas
 * aceita o do aparelho; a pagina https do app nao pode pedir http direto (conteudo misto) nem sem CORS, mas pode
 * pedir ao proprio aparelho. GET /s?url=ENDERECO repete o pedido saindo pelo IP do aparelho e reescreve listas
 * .m3u8 para que os trechos voltem por aqui. So escuta em loopback.
 */
final class ProxyLocal {
    static final int PORTA = 38517;
    private static final Pattern URI_ATTR = Pattern.compile("URI=\"([^\"]+)\"");
    private static ServerSocket servidor;
    private static final ExecutorService POOL = Executors.newCachedThreadPool();

    static synchronized void iniciar() {
        if (servidor != null) return;
        try {
            servidor = new ServerSocket(PORTA, 50, InetAddress.getByName("127.0.0.1"));
        } catch (IOException e) {
            return; // porta ocupada: o app segue pelo Worker
        }
        final ServerSocket s = servidor;
        Thread t = new Thread(() -> {
            while (!s.isClosed()) {
                try {
                    final Socket c = s.accept();
                    POOL.execute(() -> atender(c));
                } catch (IOException e) {
                    return;
                }
            }
        }, "proxy-local");
        t.setDaemon(true);
        t.start();
    }

    static synchronized void parar() {
        try {
            if (servidor != null) servidor.close();
        } catch (IOException ignored) {
        }
        servidor = null;
    }

    private static void atender(Socket c) {
        try (Socket sock = c) {
            sock.setSoTimeout(60_000);
            InputStream in = new BufferedInputStream(sock.getInputStream());
            String requisicao = linha(in);
            if (requisicao == null) return;
            String range = null;
            String l;
            while ((l = linha(in)) != null && !l.isEmpty()) {
                if (l.toLowerCase(Locale.ROOT).startsWith("range:")) range = l.substring(6).trim();
            }
            String[] p = requisicao.split(" ");
            OutputStream out = sock.getOutputStream();
            if (p.length < 2) return;
            if (p[0].equals("OPTIONS")) {
                resposta(out, 204, "No Content", "", null, 0);
                return;
            }
            if (p[1].equals("/ping")) {
                byte[] b = "pedreiraflix".getBytes(StandardCharsets.UTF_8);
                resposta(out, 200, "OK", "content-type: text/plain\r\n", b, b.length);
                return;
            }
            if (!p[1].startsWith("/s?")) {
                resposta(out, 404, "Not Found", "", null, 0);
                return;
            }
            String alvo = null;
            String nome = null;
            for (String par : p[1].substring(3).split("&")) {
                int i = par.indexOf('=');
                if (i < 0) continue;
                String k = par.substring(0, i);
                String v = URLDecoder.decode(par.substring(i + 1), "UTF-8");
                if (k.equals("url")) alvo = v;
                else if (k.equals("filename")) nome = v;
            }
            if (alvo == null || !permitido(alvo)) {
                resposta(out, 400, "Bad Request", "", null, 0);
                return;
            }
            buscar(out, alvo, range, nome, p[0].equals("HEAD"));
        } catch (Exception ignored) {
        }
    }

    /** So http(s) para enderecos publicos: o proxy nunca alcanca a rede local nem o proprio aparelho. */
    private static boolean permitido(String u) {
        try {
            URI uri = new URI(u);
            String esquema = uri.getScheme();
            if (!"http".equalsIgnoreCase(esquema) && !"https".equalsIgnoreCase(esquema)) return false;
            if (uri.getHost() == null) return false;
            for (InetAddress a : InetAddress.getAllByName(uri.getHost())) {
                if (a.isAnyLocalAddress() || a.isLoopbackAddress() || a.isLinkLocalAddress() || a.isSiteLocalAddress()) return false;
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private static void buscar(OutputStream out, String alvo, String range, String nome, boolean soCabecalho) throws IOException {
        HttpURLConnection con = null;
        String atual = alvo;
        for (int salto = 0; salto < 6; salto++) {
            con = (HttpURLConnection) new URL(atual).openConnection();
            con.setInstanceFollowRedirects(false);
            con.setConnectTimeout(15_000);
            con.setReadTimeout(30_000);
            con.setRequestProperty("User-Agent", "Mozilla/5.0");
            con.setRequestProperty("Accept-Encoding", "identity");
            if (range != null) con.setRequestProperty("Range", range);
            int s = con.getResponseCode();
            if (s >= 300 && s < 400 && con.getHeaderField("Location") != null) {
                String prox = URI.create(atual).resolve(con.getHeaderField("Location")).toString();
                con.disconnect();
                if (!permitido(prox)) {
                    resposta(out, 403, "Forbidden", "", null, 0);
                    return;
                }
                atual = prox;
                continue;
            }
            break;
        }
        int status = con.getResponseCode();
        String tipo = con.getContentType() == null ? "" : con.getContentType();
        InputStream corpo = status >= 400 ? con.getErrorStream() : con.getInputStream();
        boolean lista = tipo.toLowerCase(Locale.ROOT).contains("mpegurl") || URI.create(atual).getPath().endsWith(".m3u8");
        StringBuilder h = new StringBuilder();
        // Lista de canal que o provedor redireciona (endereco com token novo a cada pedido): devolve o redirecionamento
        // para o player recarregar o endereco final, senao cada recarga (~2 s) abriria uma sessao nova no provedor.
        if (lista && status == 200 && !atual.equals(alvo)) {
            resposta(out, 302, "Found", "location: " + local(atual, atual) + "\r\ncache-control: no-store\r\n", null, 0);
            con.disconnect();
            return;
        }
        if (lista && status == 200 && corpo != null) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] b = new byte[8192];
            int n;
            while ((n = corpo.read(b)) > 0) buf.write(b, 0, n);
            byte[] novo = reescrever(buf.toString("UTF-8"), atual).getBytes(StandardCharsets.UTF_8);
            resposta(out, 200, "OK", "content-type: application/vnd.apple.mpegurl\r\ncache-control: no-store\r\n", novo, novo.length);
            con.disconnect();
            return;
        }
        for (String k : new String[] {"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"}) {
            String v = con.getHeaderField(k);
            if (v != null) h.append(k.toLowerCase(Locale.ROOT)).append(": ").append(v).append("\r\n");
        }
        if (nome != null) h.append("content-disposition: attachment; filename=\"").append(nome.replaceAll("[\\r\\n\"]", "_")).append("\"\r\n");
        cabecalho(out, status, h.toString());
        if (!soCabecalho && corpo != null) {
            byte[] b = new byte[16384];
            int n;
            while ((n = corpo.read(b)) > 0) out.write(b, 0, n);
        }
        out.flush();
        con.disconnect();
    }

    private static String reescrever(String texto, String base) {
        StringBuilder r = new StringBuilder();
        for (String linha : texto.split("\n", -1)) {
            String t = linha.trim();
            if (t.isEmpty()) {
                r.append(linha);
            } else if (t.startsWith("#")) {
                Matcher m = URI_ATTR.matcher(linha);
                StringBuffer sb = new StringBuffer();
                while (m.find()) m.appendReplacement(sb, Matcher.quoteReplacement("URI=\"" + local(base, m.group(1)) + "\""));
                m.appendTail(sb);
                r.append(sb);
            } else {
                r.append(local(base, t));
            }
            r.append('\n');
        }
        return r.toString();
    }

    private static String local(String base, String ref) {
        try {
            String abs = URI.create(base).resolve(ref).toString();
            return "http://127.0.0.1:" + PORTA + "/s?url=" + java.net.URLEncoder.encode(abs, "UTF-8");
        } catch (Exception e) {
            return ref;
        }
    }

    private static void resposta(OutputStream out, int status, String texto, String extra, byte[] corpo, int tam) throws IOException {
        cabecalho(out, status, extra + "content-length: " + tam + "\r\n");
        if (corpo != null) out.write(corpo, 0, tam);
        out.flush();
    }

    // CORS: a pagina do app (https) e outra origem; o range e o content-range precisam passar para o video buscar trechos.
    private static void cabecalho(OutputStream out, int status, String extra) throws IOException {
        String s = "HTTP/1.1 " + status + " " + (status == 200 ? "OK" : status == 206 ? "Partial Content" : status == 302 ? "Found" : "Status") + "\r\n"
            + "access-control-allow-origin: *\r\naccess-control-allow-headers: range\r\n"
            + "access-control-expose-headers: content-range, content-length, accept-ranges\r\n"
            + "connection: close\r\n" + extra + "\r\n";
        out.write(s.getBytes(StandardCharsets.UTF_8));
    }

    private static String linha(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') return sb.toString().replace("\r", "");
            sb.append((char) c);
            if (sb.length() > 16_384) return null;
        }
        return sb.length() == 0 ? null : sb.toString();
    }
}
