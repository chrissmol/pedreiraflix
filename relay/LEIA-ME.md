# Relay do provedor

O provedor barra o IP de saída da Cloudflare (provado em 14/12/2026). `relay.js` repete os pedidos de outro IP.

1. Teste (sem mexer no site): em https://dash.deno.com (login com GitHub, sem cartão) crie um *Playground*, cole `relay.js` e salve.
2. Abra `https://SEU-PROJETO.deno.dev/?u=` + (endereço do provedor codificado), ex.:
   `https://SEU-PROJETO.deno.dev/?u=http%3A%2F%2Fdrextcdn.online%2Fplayer_api.php%3Fusername%3DUSUARIO%26password%3DSENHA`
   Deve devolver JSON com `user_info`. Se vier 403, o provedor também barra esse datacenter.
3. Se funcionou: defina `RELAY_URL` (sem barra no fim) como variável do Worker no painel da Cloudflare, ou em `vars` do `wrangler.jsonc`. Sem a variável, o Worker segue direto como antes.

Limites: só GET, só os domínios do provedor (lista `HOSTS` em `relay.js`). Deno Deploy grátis: 100 GB de saída por mês; vídeo de muitos amigos pode passar disso.
