#!/usr/bin/env bash
set -euo pipefail

if ! npx playwright install --with-deps chromium; then
  echo '::warning title=Chromium setup::First installation attempt failed. Retrying once.'
  sleep 5
  npx playwright install --with-deps chromium
fi
