#!/usr/bin/env bash
# Roda NO EC2 (chamado pelo GitHub Actions via SSH, ou na mão: bash ~/projeto_malha_lpp/deploy/atualizar.sh):
# atualiza o código para a branch do deploy e reconstrói o container da API.
# O .env (API_KEY, NOTAM_API_KEY, TOMORROW_API_KEY) não está no Git e não é mexido.
# data/cache (cache da AccuWeather e da Tomorrow.io) fica fora do Git e continua lá.
# Tudo dentro de { }: o git reset abaixo pode trocar este próprio arquivo no meio da execução.
{
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR"
# se a chave de deploy tiver command= fixo no authorized_keys, DEPLOY_BRANCH do workflow
# não chega aqui; sem ele, usa o branch padrão do GitHub (origin/HEAD)
git remote set-head origin --auto >/dev/null 2>&1 || true
DEFAULT_BRANCH="$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||')"
BRANCH="${DEPLOY_BRANCH:-${DEFAULT_BRANCH:-master}}"

echo "==> $APP_DIR @ $BRANCH"
[ -f .env ] || { echo "ERRO: falta $APP_DIR/.env (API_KEY, NOTAM_API_KEY, TOMORROW_API_KEY; veja deploy/README.md)"; exit 1; }
grep -qE '^API_KEY=.{16,}' .env || { echo "ERRO: defina API_KEY no .env (mín. 16 caracteres; gere com: openssl rand -hex 24). Sem ela a API fica aberta pelo Caddy"; exit 1; }
grep -qE '^NOTAM_API_KEY=.+' .env || { echo "ERRO: defina NOTAM_API_KEY no .env (a mesma do ~/notam_schedule/.env)"; exit 1; }

git fetch --prune origin "$BRANCH"
git checkout -q "$BRANCH"
git reset --hard "origin/$BRANCH"
echo "==> commit $(git log -1 --format='%h %s')"

NET="$(grep -E '^PROXY_NETWORK=' .env | cut -d= -f2- || true)"
NET="${NET:-fortran_default}"
docker network inspect "$NET" >/dev/null 2>&1 \
  || { echo "ERRO: rede docker '$NET' não existe (o Caddy do ~/fortran está no ar? ajuste PROXY_NETWORK no .env)"; exit 1; }

mkdir -p data/cache
docker compose up -d --build --remove-orphans
docker image prune -f >/dev/null

echo "==> esperando a API"
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:8003/api/health >/dev/null 2>&1; then
    # /health também checa o notam-schedule: 503 aqui não derruba o deploy, só avisa
    code=$(curl -s -o /tmp/malha-health.json -w '%{http_code}' http://127.0.0.1:8003/health || echo 0)
    echo "==> ok: API no ar; /health = HTTP $code $(cat /tmp/malha-health.json 2>/dev/null)"
    [ "$code" = 200 ] || echo "AVISO: /health não deu 200 (notam-schedule fora ou NOTAM_API_URL errada)"
    exit 0
  fi
  sleep 2
done
echo "ERRO: container não respondeu; últimos logs:"
docker compose logs --tail 50 malha-lpp
exit 1
}
