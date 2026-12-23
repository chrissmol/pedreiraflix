#!/usr/bin/env bash
# Chamado pelo .github/workflows/vigia.yml: confere tudo e abre, ou fecha, a issue de aviso.
set -euo pipefail

conferir() {
  local ok=0 wf ultimo
  node scripts/checar-producao.mjs --provedor || ok=1
  # Execucao cancelada (push novo) ou pulada nao conta: a seguinte e que publica.
  for wf in ci.yml deploy.yml; do
    ultimo=$(gh api "repos/$GH_REPO/actions/workflows/$wf/runs?branch=main&status=completed&per_page=30" \
      --jq '[.workflow_runs[] | select(.event != "pull_request" and (.conclusion | IN("cancelled", "skipped") | not))][0] | "\(.conclusion) \(.html_url)"')
    case "$ultimo" in
      success*) echo "OK     $wf na main" ;;
      *) echo "FALHOU $wf na main - $ultimo"; ok=1 ;;
    esac
  done
  # Token vencido ou cron parado: sem isto a vigia voltaria a rodar so de vez em quando, sem ninguem saber.
  if [ "${CRON_LIGADO:-}" = true ]; then
    if [ "$(gh api "repos/$GH_REPO/actions/workflows/vigia.yml/runs?event=workflow_dispatch&per_page=1&created=>=$(date -u -d '3 hours ago' +%FT%TZ)" --jq .total_count)" -gt 0 ]; then
      echo "OK     cron da Cloudflare"
    else
      echo "FALHOU cron da Cloudflare nao chama a vigia ha 3 h (token VIGIA_TOKEN vencido?)"; ok=1
    fi
  fi
  return $ok
}

aberta=$(gh issue list --label pedreira:vigia --state open --limit 1 --json number --jq '.[0].number // empty')

# Uma oscilacao de segundos nao vira aviso: confere de novo depois de um tempo.
if saida=$(conferir 2>&1) || { echo "$saida"; sleep "${ESPERA:-120}"; saida=$(conferir 2>&1); }; then
  echo "$saida"
  if [ -n "$aberta" ]; then gh issue close "$aberta" --comment "Voltou ao normal: todas as checagens passaram."; fi
  exit 0
fi

echo "$saida"
if [ -z "$aberta" ]; then
  gh label create pedreira:vigia --color B60205 --description "Aviso automatico: site, relay, provedor ou deploy com problema" --force
  { echo "A vigia de hora em hora falhou duas vezes seguidas. Esta issue fecha sozinha quando tudo voltar."; echo; echo '```'; echo "$saida"; echo '```'; } |
    gh issue create --title "Vigia: algo fora do ar" --label pedreira:vigia --assignee "${GH_REPO%%/*}" --body-file -
fi
