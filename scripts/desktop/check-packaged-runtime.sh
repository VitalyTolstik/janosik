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
export TMPDIR="$scratch"
export WEBKIT_DISABLE_DMABUF_RENDERER=1

use_profile() {
  profile="$1"
  mkdir -p "$profile"/{data,cache,config,home}
  export XDG_DATA_HOME="$profile/data" XDG_CACHE_HOME="$profile/cache" XDG_CONFIG_HOME="$profile/config"
  export HOME="$profile/home" CFFIXED_USER_HOME="$profile/home"
}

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
  python3 - "$profile" "$1" <<'PY'
import pathlib, sqlite3, sys
root = pathlib.Path(sys.argv[1])
language = sys.argv[2]
profiles = list(root.rglob("janosik.db"))
assert len(profiles) == 1, len(profiles)
with sqlite3.connect(profiles[0].as_uri() + "?mode=ro", uri=True) as db:
    assert db.execute("PRAGMA quick_check").fetchone()[0] == "ok"
    if not language:
        print(db.execute("SELECT id FROM Board ORDER BY id LIMIT 1").fetchone()[0])
    else:
        expected = {
            "en": ("Owner", "My board", ["To do", "In progress", "Done"]),
            "ru": ("Владелец", "Моя доска", ["План", "В работе", "Готово"]),
        }
        owner_name, board_title, column_titles = expected[language]
        owners = db.execute(
            "SELECT u.id, u.displayName, u.locale "
            "FROM DesktopProfile p JOIN User u ON p.ownerId = u.id WHERE p.id = 1"
        ).fetchall()
        boards = db.execute("SELECT id, title FROM Board").fetchall()
        assert len(owners) == len(boards) == 1, (language, owners, boards)
        owner, board = owners[0], boards[0]
        columns = db.execute(
            'SELECT id, title FROM "Column" WHERE boardId = ? ORDER BY position', (board[0],)
        ).fetchall()
        assert owner[1:] == (owner_name, language), (language, owner)
        assert board[1] == board_title, (language, board)
        assert [title for _, title in columns] == column_titles, (language, columns)
        print(owner[0], board[0], *(column_id for column_id, _ in columns))
PY
}

launch_and_save_identity() {
  local result="$1" seeded_language="${2:-}"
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
  identity "$seeded_language" >"$result"
  stop
}

if [[ "$kind" == macos ]]; then
  use_profile "$scratch"
  launch_and_save_identity "$scratch/first.txt"
  launch_and_save_identity "$scratch/second.txt"
  cmp "$scratch/first.txt" "$scratch/second.txt"
  echo "$kind package ready twice with the same board"
else
  # Generate real UTF-8 locales for the child process without changing the runner.
  export LOCPATH="$scratch/locales"
  mkdir "$LOCPATH"
  localedef --no-archive -i en_US -f UTF-8 "$LOCPATH/en_US.UTF-8"
  localedef --no-archive -i ru_RU -f UTF-8 "$LOCPATH/ru_RU.UTF-8"

  use_locale() {
    local locale=en_US.UTF-8
    if [[ "$1" == ru ]]; then
      locale=ru_RU.UTF-8
    fi
    export LANGUAGE="$1" LC_ALL="$locale" LANG="$locale"
  }

  for seed in en ru; do
    use_profile "$scratch/profile-$seed"
    other=ru
    if [[ "$seed" == ru ]]; then
      other=en
    fi
    use_locale "$seed"
    launch_and_save_identity "$scratch/$seed-first.txt" "$seed"
    use_locale "$other"
    launch_and_save_identity "$scratch/$seed-second.txt" "$seed"
    cmp "$scratch/$seed-first.txt" "$scratch/$seed-second.txt"
    echo "$kind package seeded $seed and kept the owner, board and columns after changing locale"
  done
fi
