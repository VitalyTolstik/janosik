#!/usr/bin/env bash
# Run only against fresh runner-owned packages and a temporary local profile.
set -euo pipefail

case "${1:-}" in
  appimage|deb|macos) kind="$1" ;;
  *) echo "Pass appimage, deb or macos and an installed executable." >&2; exit 2 ;;
esac
executable="$(realpath "$2")"
test -f "$executable"
test -x "$executable"
scratch="$(mktemp -d)"
readonly executable scratch
app=""
stop() {
  if [[ -n "$app" ]]; then
    if [[ "$kind" == macos ]]; then
      kill "$app" 2>/dev/null || true
    else
      kill -- "-$app" 2>/dev/null || true
    fi
    wait "$app" 2>/dev/null || true
    app=""
  fi
}
cleanup() {
  stop
  if [[ -d "$scratch" && "$scratch" == */tmp.* && -O "$scratch" ]]; then
    rm -rf -- "$scratch"
  fi
}
trap cleanup EXIT
mkdir "$scratch/data" "$scratch/cache" "$scratch/config" "$scratch/home"
export XDG_DATA_HOME="$scratch/data" XDG_CACHE_HOME="$scratch/cache" XDG_CONFIG_HOME="$scratch/config"
export HOME="$scratch/home" CFFIXED_USER_HOME="$scratch/home"
export TMPDIR="$scratch"
export WEBKIT_DISABLE_DMABUF_RENDERER=1

get_ready() {
  for _ in {1..120}; do
    kill -0 "$app" 2>/dev/null || { tail -n 12 "$scratch/run.log" >&2; return 1; }
    for port in 3847 3848 3849; do
      if curl --silent --fail --noproxy '*' --max-time 1 "http://127.0.0.1:$port/api/v1/health/ready" \
          | python3 -c 'import json,sys; assert json.load(sys.stdin)["status"]=="ok"' 2>/dev/null; then
        return 0
      fi
    done
    sleep 0.15
  done
  echo "Packaged runtime never became ready" >&2
  return 1
}

identity() {
  python3 - "$scratch" <<'PY'
import pathlib, sqlite3, sys
root = pathlib.Path(sys.argv[1])
profiles = list(root.rglob("janosik.db"))
assert len(profiles) == 1, len(profiles)
with sqlite3.connect(profiles[0].as_uri() + "?mode=ro", uri=True) as db:
    assert db.execute("PRAGMA quick_check").fetchone()[0] == "ok"
    print(db.execute("SELECT id FROM Board ORDER BY id LIMIT 1").fetchone()[0])
PY
}

for launch in first second; do
  for port in 3847 3848 3849; do
    if curl --silent --fail --noproxy '*' --max-time 1 "http://127.0.0.1:$port/api/v1/health/ready" >/dev/null; then
      echo "Loopback port is already in use" >&2
      exit 1
    fi
  done
  if [[ "$kind" == appimage ]]; then
    setsid "$executable" --appimage-extract-and-run >"$scratch/run.log" 2>&1 &
  elif [[ "$kind" == deb ]]; then
    setsid "$executable" >"$scratch/run.log" 2>&1 &
  else
    "$executable" >"$scratch/run.log" 2>&1 &
  fi
  app=$!
  get_ready
  identity >"$scratch/$launch.txt"
  stop
done
cmp "$scratch/first.txt" "$scratch/second.txt"
echo "$kind package ready twice with the same board"
