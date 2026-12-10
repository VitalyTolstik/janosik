#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")" && pwd)
cd "$root"
export E2E_QUARANTINE=only

# The quarantine lane uses the same isolated environments as the required
# suites, including the two separate global admin SMTP phases.
run_suite() {
  local name=$1
  shift
  env PLAYWRIGHT_HTML_OUTPUT_DIR="playwright-report-quarantine-$name" \
    "$@" bash run-docker.sh --pass-with-no-tests --output "test-results-quarantine-$name"
}

result=0
run_suite app || result=1
run_suite no-mail E2E_MAIL_DISABLED_TEST=1 || result=1
run_suite admin E2E_ADMIN_TEST=1 || result=1
run_suite admin-global E2E_ADMIN_GLOBAL_TEST=1 || result=1
run_suite admin-email E2E_ADMIN_GLOBAL_TEST=1 E2E_ADMIN_EMAIL_SAVE_TEST=1 || result=1
exit "$result"
