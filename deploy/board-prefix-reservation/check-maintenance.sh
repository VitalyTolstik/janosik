#!/bin/sh
set -eu

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "Usage: $0 <app-origin> [full-http-mcp-url]" >&2
  exit 2
fi

check() {
  # Invalid JSON keeps the probe non-mutating when pointed at an open API.
  response=$(curl --silent --show-error --max-time 10 --include \
    --write-out '\n%{http_code}' --header 'Content-Type: application/json' \
    --data '{' "$1")
  if [ "$(printf '%s\n' "$response" | tail -n 1)" != "503" ] ||
    ! printf '%s\n' "$response" | grep -Eq '"code"[[:space:]]*:[[:space:]]*"board_prefix_reservation_in_progress"'; then
    echo "Expected the prefix reservation maintenance response at $1" >&2
    exit 1
  fi
  # Ignore interim responses and never accept a header-looking line in the body.
  if ! printf '%s\n' "$response" | awk '
    /^HTTP\/[0-9.]+[[:space:]]+503([[:space:]]|$)/ { headers = 1; next }
    headers && /^[[:space:]]*$/ { exit }
    headers && tolower($0) ~ /^retry-after:/ {
      count++
      valid = ($0 ~ /^[^:]+:[[:space:]]*60[[:space:]]*$/)
    }
    END { exit !(count == 1 && valid) }
  '; then
    echo "Expected exactly one Retry-After: 60 header at $1" >&2
    exit 1
  fi
  echo "Maintenance verified at $1"
}

app_origin=${1%/}
check "$app_origin/api/v1/boards"
check "$app_origin/api/v1/boards/import"
check "$app_origin/api/v1/admin/boards"
if [ "$#" -eq 2 ]; then
  check "$2"
fi
