#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
test_dir=$(mktemp -d)
export JANOSIK_INSTALL_DIR="$test_dir/instance"
export JANOSIK_COMPOSE_FILE="$root/docker-compose.yml"
export JANOSIK_IMAGE=${JANOSIK_IMAGE:-janosik-selfhost-local}
export JANOSIK_TAG=${JANOSIK_TAG:-codex}
source "$root/scripts/disposable-compose.sh"
restore="$test_dir/restore"
restore_project="janosik-restore-$(openssl rand -hex 8)"
export JANOSIK_INSTALL_PORT
JANOSIK_INSTALL_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
cleanup() {
  if [[ -f "$restore/.env" ]] && grep -Fxq "COMPOSE_PROJECT_NAME=$restore_project" "$restore/.env"; then
    (cd "$restore" && fixture_compose down -v) || true
  fi
  if [[ -f "$JANOSIK_INSTALL_DIR/.env" && -f "$JANOSIK_INSTALL_DIR/docker-compose.yml" ]]; then
    (cd "$JANOSIK_INSTALL_DIR" && fixture_compose down -v --remove-orphans) || true
  fi
  rm -rf "$test_dir"
}
trap cleanup EXIT

bash "$root/install.sh"
original_env=$(sha256sum "$JANOSIK_INSTALL_DIR/.env")
if bash "$root/install.sh"; then
  echo "Installer overwrote an existing installation" >&2; exit 1
fi
[[ $(sha256sum "$JANOSIK_INSTALL_DIR/.env") == "$original_env" ]]

(cd "$JANOSIK_INSTALL_DIR" && SMTP_HOST=smtp.example.test SMTP_PORT=2525 SETTINGS_SECRET=test-secret ALLOW_PUBLIC_SHARES=false fixture_compose config --format json) | python3 -c '
import json, sys
config = json.load(sys.stdin)
app = config["services"]["app"]
env = app["environment"]
assert env["REDIS_URL"] == "redis://redis:6379"
assert app["ports"][0]["host_ip"] == "127.0.0.1"
expected = {"SMTP_HOST":"smtp.example.test", "SMTP_PORT":"2525", "SETTINGS_SECRET":"test-secret", "ALLOW_PUBLIC_SHARES":"false", "ALLOW_BOOTSTRAP_USER":"true"}
assert all(str(env[key]) == value for key, value in expected.items())
print("Compose optional settings: OK")
'

# Inspect the actual 302 separately so a healthy redirect cannot hide a missing UI.
python3 - <<'PY'
import http.client, json, os
def probe(path, status, method='GET'):
    conn = http.client.HTTPConnection('127.0.0.1', int(os.environ['JANOSIK_INSTALL_PORT']), timeout=10)
    try:
        conn.request(method, path)
        response = conn.getresponse()
        assert response.status == status, (method, path, response.status)
        return response.headers, response.read()
    finally:
        conn.close()
for method in ('GET', 'HEAD'):
    headers, _ = probe('/?mode=register&lng=ru&unknown=drop', 302, method)
    assert headers['Location'] == '/app/?lng=ru&mode=register'
    assert headers['Cache-Control'] == 'no-store'
probe('/api/v1/health/ready', 200)
_, config = probe('/api/v1/auth/config', 200)
assert json.loads(config)['docsBaseUrl'] is None
_, shell = probe('/app/', 200)
assert b'/app/assets/' in shell
for path in ('/app/admin', '/app/board/example?cardKey=JC-129', '/app/inbox?tab=invitations', '/app/s/token?embed=1'):
    headers, page = probe(path, 200)
    assert page == shell, path
    if path.startswith('/app/s/'):
        assert 'frame-ancestors *' in headers['Content-Security-Policy']
        assert 'X-Frame-Options' not in headers
for path in ('/app/sw.js', '/app/manifest.webmanifest', '/app/version.json', '/_janosik/gateway.css'):
    _, body = probe(path, 200)
    assert body and body != shell, path
for path in ('/docs/', '/ru/docs/', '/app/assets/missing.js', '/api/v1/missing'):
    probe(path, 404)
print('UI entry, deep links, PWA, API and legacy paths: OK')
PY

python3 - <<'PY'
import json, os, urllib.request
base = 'http://localhost:' + os.environ['JANOSIK_INSTALL_PORT'] + '/api/v1'
def post(path, data, token=None):
    headers = {'Content-Type': 'application/json'}
    if token: headers['Authorization'] = 'Bearer ' + token
    req = urllib.request.Request(base + path, json.dumps(data).encode(), headers)
    with urllib.request.urlopen(req) as response: return json.load(response)
auth = post('/auth/register', {'email':'smoke@example.test', 'password':'smoke-test-password'})
assert auth['user']['email'] == 'smoke@example.test'
# TASK-166: new tokens are worker-scoped and cannot create boards; the smoke
# test deliberately uses an admin-scoped key to keep testing board creation.
key = post('/users/me/tokens', {'name':'smoke', 'scopePreset':'admin'}, auth['accessToken'])['token']
post('/boards', {'title':'Persistence smoke'}, key)
print('Registration, API key, and board creation: OK')
PY

(cd "$JANOSIK_INSTALL_DIR" && fixture_compose exec -T app sh -c 'printf backup-marker > /data/uploads/.smoke-marker')
backup="$test_dir/backup"
mkdir -m 700 "$backup"
(
  cd "$JANOSIK_INSTALL_DIR"
  umask 077
  cp .env docker-compose.yml "$backup/"
  fixture_compose stop app
  fixture_compose stop log-journal
  fixture_compose exec -T postgres pg_dump -U janosik janosik > "$backup/postgres.sql"
  docker run --rm --volumes-from "$(fixture_compose ps -aq app):ro" alpine:3.20 \
    tar czf - -C /data/uploads . > "$backup/uploads.tar.gz"
  docker run --rm --volumes-from "$(fixture_compose ps -aq log-journal):ro" alpine:3.20 \
    tar czf - -C /data/journal . > "$backup/journal.tar.gz"
  docker run --rm --volumes-from "$(fixture_compose ps -aq log-journal):ro" alpine:3.20 \
    sh -ec 'cd /data/journal && sha256sum ./*.sqlite' > "$backup/journal.sha256"
  cd "$backup"
  test -s postgres.sql
  tar tzf uploads.tar.gz > /dev/null
  tar tzf journal.tar.gz > journal-files
  grep -q '\.sqlite$' journal-files
  sha256sum .env docker-compose.yml postgres.sql journal.sha256 uploads.tar.gz journal.tar.gz > SHA256SUMS
)
verify_backup() {
  (cd "$1" && sha256sum -c SHA256SUMS)
}
# Reject incomplete and altered copies before starting a target.
cp -R "$backup" "$test_dir/incomplete"
rm "$test_dir/incomplete/uploads.tar.gz"
if verify_backup "$test_dir/incomplete" >/dev/null 2>&1; then exit 1; fi
cp "$backup/uploads.tar.gz" "$test_dir/incomplete/"
printf '\n' >> "$test_dir/incomplete/postgres.sql"
if verify_backup "$test_dir/incomplete" >/dev/null 2>&1; then exit 1; fi
verify_backup "$backup"
(cd "$JANOSIK_INSTALL_DIR" && fixture_compose up -d --wait --wait-timeout 240 log-journal app)
python3 - <<'PY'
import json, os, urllib.request
base = 'http://localhost:' + os.environ['JANOSIK_INSTALL_PORT'] + '/api/v1'
def post(path, data, token=None):
    headers = {'Content-Type': 'application/json'}
    if token: headers['Authorization'] = 'Bearer ' + token
    req = urllib.request.Request(base + path, json.dumps(data).encode(), headers)
    with urllib.request.urlopen(req) as response: return json.load(response)
auth = post('/auth/login', {'email':'smoke@example.test', 'password':'smoke-test-password'})
post('/boards', {'title':'Created after backup'}, auth['accessToken'])
PY
(cd "$JANOSIK_INSTALL_DIR" && fixture_compose exec -T app sh -c 'printf changed > /data/uploads/.smoke-marker')
(cd "$JANOSIK_INSTALL_DIR" && fixture_compose stop app)
# Restore only into a new Compose project. Never clear or reuse source volumes.
mkdir -m 700 "$restore"
cp "$backup/docker-compose.yml" "$restore/"
sed "s/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=$restore_project/" "$backup/.env" > "$restore/.env"
(
  cd "$restore"
  grep -Fxq "COMPOSE_PROJECT_NAME=$restore_project" .env
  existing=$(docker volume ls -q --filter "label=com.docker.compose.project=$restore_project")
  containers=$(docker ps -aq --filter "label=com.docker.compose.project=$restore_project")
  [[ -z $existing$containers ]]
  fixture_compose up -d --wait postgres redis
  fixture_compose create --no-recreate app log-journal
  fixture_compose exec -T postgres psql -v ON_ERROR_STOP=1 -U janosik janosik < "$backup/postgres.sql" > /dev/null
  docker run --rm -i --volumes-from "$(fixture_compose ps -aq app)" alpine:3.20 \
    sh -ec 'test -z "$(ls -A /data/uploads)" && tar xzf - -C /data/uploads' < "$backup/uploads.tar.gz"
  docker run --rm -i --volumes-from "$(fixture_compose ps -aq log-journal)" alpine:3.20 \
    sh -ec 'test -z "$(ls -A /data/journal)" && tar xzf - -C /data/journal' < "$backup/journal.tar.gz"
  # Compare file bytes before journal startup writes new events.
  docker run --rm -i --volumes-from "$(fixture_compose ps -aq log-journal):ro" alpine:3.20 \
    sh -ec 'cd /data/journal && sha256sum -c -' < "$backup/journal.sha256"
  fixture_compose up -d --wait --no-deps log-journal
  fixture_compose up -d --wait --wait-timeout 240 app
)
(cd "$restore" && fixture_compose exec -T app sh -c 'test "$(cat /data/uploads/.smoke-marker)" = backup-marker')
python3 - <<'PY'
import json, os, urllib.request
base = 'http://localhost:' + os.environ['JANOSIK_INSTALL_PORT'] + '/api/v1'
req = urllib.request.Request(base + '/auth/login', json.dumps({'email':'smoke@example.test','password':'smoke-test-password'}).encode(), {'Content-Type':'application/json'})
with urllib.request.urlopen(req) as response: token = json.load(response)['accessToken']
req = urllib.request.Request(base + '/boards', headers={'Authorization':'Bearer ' + token})
with urllib.request.urlopen(req) as response: boards = json.load(response)
assert any(board['title'] == 'Persistence smoke' for board in boards), boards
assert not any(board['title'] == 'Created after backup' for board in boards), boards
print('Database and uploads restored, login and board persistence: OK')
PY
(cd "$restore" && fixture_compose exec -T app node /app/backend/scripts/admin-cli.cjs list)
