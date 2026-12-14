# Relay do provedor

O provedor barra o IP de saída da Cloudflare (provado em 14/12/2026: o mesmo código logou saindo do IP de casa). O relay repete os pedidos de outro IP.

## Vercel (grátis, sem cartão; Deno Deploy e Val Town encerraram cadastros)
1. https://vercel.com/signup, entrar com o GitHub (plano Hobby).
2. Add New > Project > importar `chrissmol/pedreiraflix` (branch com o relay). Não mude nada; Deploy. O `vercel.json` já pula build e roda a função em São Paulo (gru1).
3. Teste: `https://SEU-PROJETO.vercel.app/api/relay?u=` + endereço do provedor codificado, ex.
   `.../api/relay?u=http%3A%2F%2Fdrextcdn.online%2Fplayer_api.php%3Fusername%3DUSUARIO%26password%3DSENHA`
   Deve devolver JSON com `user_info`; 403 = o provedor também barra esse datacenter.
4. Funcionou: defina `RELAY_URL=https://SEU-PROJETO.vercel.app/api/relay` no Worker. Sem a variável nada muda.

Limites: só GET, só os domínios do provedor (`HOSTS` em `relay.js`); Hobby é para uso pessoal, 100 GB/mês.
