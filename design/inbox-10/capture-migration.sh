#!/usr/bin/env bash
# INBOX-10 migration evidence: clean install plus the upgraded existing DB.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
pg=janosik-postgres

clean_db=janosik_inbox10_clean
existing_db=janosik_test

{
  echo "created: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  docker exec "$pg" psql -U janosik -d postgres \
    -c "DROP DATABASE IF EXISTS $clean_db" \
    -c "CREATE DATABASE $clean_db"
  cd "$root/backend"
  DATABASE_URL="postgresql://janosik:janosik@localhost:5433/$clean_db" \
    npx prisma migrate deploy
} > "$here/migrate-clean.log" 2>&1

{
  echo "Existing test DB (all pre-card migrations applied, then this card):"
  docker exec "$pg" psql -U janosik -d "$existing_db" -AtF ' | ' \
    -c "SELECT migration_name, finished_at FROM _prisma_migrations WHERE migration_name LIKE '%inbox_10%'"
  echo
  echo "Enum in the upgraded existing DB:"
  docker exec "$pg" psql -U janosik -d "$existing_db" -Atc \
    "SELECT enumlabel FROM pg_enum JOIN pg_type ON pg_enum.enumtypid = pg_type.oid WHERE pg_type.typname = 'NotificationMailKind' ORDER BY enumsortorder"
  echo
  echo "Enum in the clean DB:"
  docker exec "$pg" psql -U janosik -d "$clean_db" -Atc \
    "SELECT enumlabel FROM pg_enum JOIN pg_type ON pg_enum.enumtypid = pg_type.oid WHERE pg_type.typname = 'NotificationMailKind' ORDER BY enumsortorder"
} > "$here/migration-state.log" 2>&1

cat "$here/migration-state.log"
