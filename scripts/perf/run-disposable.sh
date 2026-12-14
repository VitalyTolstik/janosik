#!/usr/bin/env bash
# Only creates fixtures on a newly started local stack. No external API or keys.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
profile=$1
out=$2
case "$profile" in
  pr) agents=50; boards=1; cards=800; cadence=10s ;;
  C) agents=100; boards=1; cards=800; cadence=20s ;;
  A) agents=500; boards=20; cards=400; cadence=10s ;;
  B) agents=1000; boards=50; cards=240; cadence=15s ;;
  D) agents=500; boards=1; cards=1000; cadence=60s ;;
  E) agents=1; boards=1; cards=1 ;;
  F) agents=1; boards=1; cards=1000 ;;
  *) echo "Use pr, A, B, C, D, E or F" >&2; exit 2 ;;
esac
export JANOSIK_IMAGE=${JANOSIK_IMAGE:-janosik-selfhost-local}
export JANOSIK_TAG=${JANOSIK_TAG:-codex}
docker image inspect "$JANOSIK_IMAGE:$JANOSIK_TAG" --format '{{.Id}} {{.Architecture}}'
tmp=$(mktemp -d)
export JANOSIK_INSTALL_DIR="$tmp/instance"
export JANOSIK_COMPOSE_FILE="$PWD/docker-compose.yml"
unset COMPOSE_FILE COMPOSE_ENV_FILES COMPOSE_PROJECT_NAME COMPOSE_PROFILES PORT PUBLIC_ORIGIN APP_BIND_ADDRESS
unset PERF_TOKEN JANOSIK_PERF_TOKEN JANOSIK_PERF_RECYCLE_TOKEN JANOSIK_PERF_BASE_URL
unset JANOSIK_PERF_BOARDS JANOSIK_PERF_PG_URL JANOSIK_PERF_REDIS_URL
unset SMTP_HOST SMTP_USER SMTP_PASS SMTP_FROM SMTP_PORT SMTP_SECURE DOCS_BASE_URL
unset ALLOW_REGISTRATION ALLOW_BOOTSTRAP_USER JWT_SECRET POSTGRES_PASSWORD POSTGRES_DB POSTGRES_USER
# The fixture uses distinct keys for one owner. Isolate volume from policy limits.
export THROTTLE_LIMIT=120000 BOARD_RATE_LIMIT=120000 AGENT_SESSION_RATE_LIMIT=120000 AGENT_TOKEN_RATE_LIMIT=120000
export JANOSIK_INSTALL_PORT
JANOSIK_INSTALL_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
stack() { (cd "$JANOSIK_INSTALL_DIR" && docker compose "$@"); }
sampler=
cleanup() {
  if [[ -n $sampler ]]; then kill "$sampler" 2>/dev/null || true; fi
  if [[ -f "$JANOSIK_INSTALL_DIR/.env" ]] && grep -Eq '^COMPOSE_PROJECT_NAME=janosik-[a-f0-9]{8}$' "$JANOSIK_INSTALL_DIR/.env"; then
    stack down -v || echo "Check test project cleanup" >&2
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT
mkdir -p "$out" "$JANOSIK_INSTALL_DIR"
if [[ $profile == E ]]; then
  cat > "$JANOSIK_INSTALL_DIR/docker-compose.override.yml" <<'YAML'
services:
  app:
    environment:
      SSE_MAX_PER_USER: "3100"
YAML
fi
bash install.sh
port="$JANOSIK_INSTALL_PORT"
app=$(stack ps -q app)
[[ -n $app && $(docker port "$app" 3000/tcp) == "127.0.0.1:$port" ]]
node scripts/perf/seed-disposable.mjs "$port" "$tmp" "$agents" "$boards" "$cards"
case "$profile" in
  E) scenario=(--scenario S5 --sse 3000 --ramp 60s --hold 10m) ;;
  F) scenario=(--scenario S6 --concurrency 500 --repeats 1) ;;
  *) scenario=(--scenario S2 --card-intents --no-burst --agents "$agents" --duration 2m --cadence "$cadence" --recycle --recycle-token-file "$tmp/owner") ;;
esac
# Profile D fills the board's 1,000-card limit in two passes. A jittered
# third pass would race the admin recycler against the shutdown deadline.
if [[ $profile == D ]]; then scenario+=(--jitter 0); fi
# The API is PID 1 of the self-host image. Only read local Linux /proc
# after verifying that Docker's init process is the expected API process.
probe=()
pid=$(docker inspect -f '{{.State.Pid}}' "$app")
if [[ -r /proc/$pid/cmdline ]] && grep -aq 'dist/main.js' "/proc/$pid/cmdline"; then
  probe=(--api-pid "$pid")
fi
docker stats --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' "$app" "$(stack ps -q postgres)" > "$out/$profile.stats" &
sampler=$!
node scripts/perf/agent-scale.mjs --base-url "http://127.0.0.1:$port/api/v1" \
  --token-file "$tmp/tokens" --board "$(cat "$tmp/boards")" --label "capacity-$profile" \
  --output "$out/$profile.json" "${probe[@]}" "${scenario[@]}"
