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
case "$*" in
  'compose version'|info) exit 0;;
  'compose config --services') echo app;;
  'compose up -d --wait --wait-timeout 240 app')
    [[ -z "$JANOSIK_IMAGE$JANOSIK_TAG$JANOSIK_MCP_IMAGE$COMPOSE_PROJECT_NAME$COMPOSE_FILE$PORT$APP_BIND_ADDRESS" ]]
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
if FAIL=image bash install.sh >log 2>&1; then exit 1; else [[ $? == 17 ]]; fi
[[ ! -e started ]]
sha256sum janosik/.env janosik/docker-compose.yml > hash
if bash install.sh >log 2>&1; then exit 1; fi
grep -q 'nothing was overwritten' log
sha256sum -c hash
JANOSIK_INSTALL_DIR=fresh bash install.sh >log
[[ -f started ]]
echo 'Public installer release selection, download recovery and restart protection: OK'
