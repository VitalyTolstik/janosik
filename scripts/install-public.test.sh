#!/usr/bin/env bash
# Exercise the release-download branch without a network or Docker daemon.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
cp "$root/install.sh" .
mkdir bin
export PATH="$tmp/bin:$PATH"
unset JANOSIK_COMPOSE_FILE JANOSIK_INSTALL_DIR JANOSIK_INSTALL_PORT
export JANOSIK_IMAGE=development JANOSIK_MCP_IMAGE=development JANOSIK_TAG=latest
export COMPOSE_PROJECT_NAME=unrelated COMPOSE_FILE=unrelated PORT=4444 APP_BIND_ADDRESS=0.0.0.0
export COMPOSE_DISABLE_ENV_FILE=1 COMPOSE_PROFILES=mcp COMPOSE_ENV_FILES=other
export POSTGRES_USER=other POSTGRES_DB=other POSTGRES_PASSWORD=other JWT_SECRET=other
export PUBLIC_ORIGIN=https://other.invalid COOKIE_SECURE=true ALLOW_BOOTSTRAP_USER=false
export REDIS_URL=redis://other.invalid:6379 SMTP_HOST=other.invalid SETTINGS_SECRET=other
cat >bin/curl <<'SH'
#!/usr/bin/env bash
set -eu
case "$*" in
  *https://github.com/VitalyTolstik/janosik/releases/latest)
    printf 'https://github.com/VitalyTolstik/janosik/releases/tag/%s' "$TAG";;
  *)
    [[ $2 == https://raw.githubusercontent.com/VitalyTolstik/janosik/v1.2.3/docker-compose.yml && $3 == -o ]]
    printf 'services:\n  app:\n    image: test\n' > "$4"
    if [[ $FAIL == download ]]; then exit 18; fi;;
esac
SH
cat >bin/docker <<'SH'
#!/usr/bin/env bash
set -e
if [[ $1 == ps || $1 == volume ]]; then
  [[ $* =~ --filter\ label=com\.docker\.compose\.project=janosik-[a-f0-9]{8}$ ]]
  if [[ $FAIL == collision ]]; then echo occupied; fi
  exit 0
fi
if [[ $1 == compose && $2 == -p ]]; then
  [[ $3 =~ ^janosik-[a-f0-9]{8}$ && $4 == --env-file && $5 == .env ]]
  grep -Fxq "COMPOSE_PROJECT_NAME=$3" .env
  shift 5
  set -- compose "$@"
elif [[ $* != 'compose version' && $* != info ]]; then
  exit 2
fi
case "$*" in
  'compose version'|info) exit 0;;
  'compose config --services') echo app;;
  'compose up -d --wait --wait-timeout 240 app')
    [[ -z "$JANOSIK_IMAGE$JANOSIK_TAG$JANOSIK_MCP_IMAGE$COMPOSE_PROJECT_NAME$COMPOSE_FILE$PORT$APP_BIND_ADDRESS" ]]
    [[ -z "$COMPOSE_DISABLE_ENV_FILE$COMPOSE_PROFILES$COMPOSE_ENV_FILES" ]]
    [[ -z "$POSTGRES_USER$POSTGRES_DB$POSTGRES_PASSWORD$JWT_SECRET$COOKIE_SECURE" ]]
    [[ -z "$REDIS_URL$SMTP_HOST$PUBLIC_ORIGIN$ALLOW_BOOTSTRAP_USER$SETTINGS_SECRET" ]]
    grep -Fxq 'JANOSIK_TAG=v1.2.3' .env
    grep -Fxq 'APP_BIND_ADDRESS=127.0.0.1' .env
    grep -Fxq 'PORT=3210' .env
    if [[ $FAIL == image ]]; then exit 17; fi
    touch ../started;;
  *) exit 2;;
esac
SH
chmod +x bin/*
export FAIL= TAG
for TAG in v1.2.4-rc.1 mcp-v1.2.4 latest; do
  if bash install.sh >log 2>&1; then exit 1; fi
  grep -q 'No stable Janosik release' log
  [[ ! -e janosik/.env && ! -e janosik/docker-compose.yml ]]
done
TAG=v1.2.3
if FAIL=download bash install.sh >log 2>&1; then exit 1; fi
[[ -z "$(ls -A janosik)" ]]
if FAIL=collision bash install.sh >log 2>&1; then exit 1; fi
grep -q 'already in use' log
[[ -z "$(ls -A janosik)" ]]
if FAIL=image bash install.sh >log 2>&1; then exit 1; else [[ $? == 17 ]]; fi
[[ ! -e started ]]
sha256sum janosik/.env janosik/docker-compose.yml > hash
if bash install.sh >log 2>&1; then exit 1; fi
grep -q 'nothing was overwritten' log
sha256sum -c hash
JANOSIK_INSTALL_DIR=fresh bash install.sh >log
[[ -f started ]]
echo 'Public installer release selection, download recovery and restart protection: OK'

# No parent project or external service should affect either test driver.
(
  export JANOSIK_COMPOSE_FILE="$root/docker-compose.yml"
  source "$root/scripts/disposable-compose.sh"
  [[ -z ${COMPOSE_DISABLE_ENV_FILE-}${COMPOSE_FILE-}${COMPOSE_PROJECT_NAME-} ]]
  [[ -z ${REDIS_URL-}${POSTGRES_PASSWORD-}${JWT_SECRET-}${SMTP_HOST-}${PORT-} ]]
  [[ $JANOSIK_IMAGE == development && $JANOSIK_TAG == latest ]]
  cd fresh
  docker() {
    [[ $1 == ps && $* == *"label=com.docker.compose.project.working_dir=$PWD" ]] || exit 1
  }
  fixture_compose down -v
)
echo 'Disposable project isolation and cleanup guard: OK'
