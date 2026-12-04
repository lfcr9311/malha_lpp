#!/usr/bin/env bash
# Sobe tudo para teste local: notam_schedule (API de NOTAMs) + esta API.
# Uso: ./run.sh      (Ctrl+C derruba os dois)
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
NOTAM_DIR="${NOTAM_DIR:-$DIR/../notam_schedule}"
cd "$DIR"

[ -f .env ] || { cp .env.example .env; echo ">> .env criado a partir do .env.example"; }

# Porta do notam_schedule tirada da NOTAM_API_URL do .env (padrão 8002)
NOTAM_URL="$(grep -E '^NOTAM_API_URL=' .env | cut -d= -f2- | tr -d '[:space:]')"
NOTAM_URL="${NOTAM_URL:-http://localhost:8002}"
NOTAM_PORT="$(echo "$NOTAM_URL" | sed -nE 's#^https?://[^:/]+:([0-9]+).*#\1#p')"
NOTAM_PORT="${NOTAM_PORT:-8002}"

NOTAM_PID=""
cleanup() {
  [ -n "$NOTAM_PID" ] && kill "$NOTAM_PID" 2>/dev/null && echo ">> notam_schedule parado"
}
trap cleanup EXIT INT TERM

# 1) notam_schedule
if curl -sf -m 3 "http://localhost:$NOTAM_PORT/api/health" >/dev/null; then
  echo ">> notam_schedule já está no ar na porta $NOTAM_PORT"
else
  [ -x "$NOTAM_DIR/.venv/bin/notam-schedule-api" ] || { echo "!! não achei $NOTAM_DIR/.venv/bin/notam-schedule-api"; exit 1; }
  echo ">> subindo notam_schedule na porta $NOTAM_PORT (log: /tmp/notam_schedule.log)"
  (cd "$NOTAM_DIR" && exec .venv/bin/notam-schedule-api --host 127.0.0.1 --port "$NOTAM_PORT") >/tmp/notam_schedule.log 2>&1 &
  NOTAM_PID=$!
  for _ in $(seq 1 30); do
    curl -sf -m 2 "http://localhost:$NOTAM_PORT/api/health" >/dev/null && break
    kill -0 "$NOTAM_PID" 2>/dev/null || { echo "!! notam_schedule caiu:"; tail -20 /tmp/notam_schedule.log; exit 1; }
    sleep 1
  done
  curl -sf -m 2 "http://localhost:$NOTAM_PORT/api/health" >/dev/null || { echo "!! notam_schedule não respondeu"; exit 1; }
  echo ">> notam_schedule ok"
fi

# 2) derruba instância antiga desta API (ela só lê o .env ao subir)
PORT="$(grep -E '^PORT=' .env | cut -d= -f2- | tr -d '[:space:]')"
PORT="${PORT:-3000}"
pkill -f "$DIR/node_modules/.bin/nest start" 2>/dev/null || true
for p in $(ss -ltnp 2>/dev/null | grep -E ":$PORT\b" | grep -oP 'pid=\K[0-9]+' | sort -u); do
  if [ "$(readlink "/proc/$p/cwd")" = "$DIR" ]; then
    kill "$p" && echo ">> instância antiga da API (pid $p) parada"
  fi
done
sleep 1

# 3) esta API, em primeiro plano
echo ">> subindo projeto_malha_lpp (Ctrl+C para parar tudo)"
npm run build
node --enable-source-maps dist/main
