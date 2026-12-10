#!/usr/bin/env bash
set -euo pipefail

export E2E_SITE_URL=http://127.0.0.1:4300/

# The standalone preview serves the site. Its app links use a separate origin.
SITE_URL="$E2E_SITE_URL" PUBLIC_APP_URL=https://app.example.invalid/ npm run build -w site

(
  cd site
  exec ../node_modules/.bin/astro preview --host 127.0.0.1 --port 4300
) &
preview_pid=$!
trap 'kill "$preview_pid" 2>/dev/null || true' EXIT

curl --fail --silent --show-error --retry 20 --retry-connrefused --retry-delay 1 \
  --max-time 2 "${E2E_SITE_URL}docs/" >/dev/null

npm run test -w e2e -- --workers=2 \
  tests/docs/accessibility.spec.ts tests/docs/crawl.spec.ts \
  tests/docs/links.spec.ts tests/docs/pages.spec.ts
