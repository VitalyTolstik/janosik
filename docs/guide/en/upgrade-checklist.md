# Upgrade checklist

Before updating your instance, back up your data and check that you can
restore it if a step fails. Rehearse on an isolated installation first.

## Before the maintenance window

- Record the tag, image digests, volume names and overrides in use. Run
  `docker compose config --services` and `docker compose images` in the
  installation directory. Compare them with the
  [release notes](https://github.com/VitalyTolstik/janosik/releases).
- Download the source archive for the installed tag from GitHub Releases.
  Keep `docs/SELF-HOSTING.md` and the operations guide it links to offline.
  Look for `docs/runbooks.md` or `site/src/content/docs/docs/runbooks.md` in
  the archive. Use the installed tag for backup and restore. Download the
  target release's `docs/runbooks.md` for the upgrade. If the installation
  has never run `log-journal`, follow “Upgrading an installation without a
  journal” there. Save the running images before
  pulling any new ones, since tags can be reused.
- Practice a restore with **new, isolated volumes**, a fresh Redis and external
  delivery disabled. Check a known attachment and sign in. Budget space for
  PostgreSQL, uploads, journal, images and a working copy.
- Check [migration prerequisites](self-hosting.md#migration-prerequisites) before starting the new
  app. For multiple replicas, use the [separate migration and rollout](self-hosting.md#proxy-rollout-and-rollback).

## Stage the new version

For a single instance, put the target release's Compose file in `compose.next.yml`
next to the installed one. Copy `.env` to a protected `.env.next`. Set `JANOSIK_TAG`
to the matching tag. Preserve secrets, project name, origin, storage and bindings.
Check for shell overrides. Include any extra Compose files with `-f` in the
same order as on the target installation. Check the files privately.
Do not post expanded environment values in an issue.

```bash
docker compose --env-file .env.next -f compose.next.yml config --quiet
docker compose --env-file .env.next -f compose.next.yml pull
```

If using the gateway, [pull the MCP image](runbooks.md#upgrade) too.
Pause agents and other writers, drain queues, and take a
[final backup](runbooks.md#backup) **before** replacing the installed
files. If the collector is installed, include all journal segments and `retention.json`. Keep writers
stopped. If verification fails, stop here.

## Verify the change

Apply the reviewed files using the [upgrade runbook](runbooks.md#upgrade).
For boards without prefixes, [migrate board keys](runbooks.md#board-keys)
before starting the API. Bring up the collector before the app. Check migration output and
then verify the following using a disposable board.

| Check | Expected result |
| --- | --- |
| `GET /api/v1/health/ready` | HTTP 200. Database is up and Redis is up if enabled. |
| `/app/` and `/app/admin` | Board account and master account sign in separately. |
| Card link | A copied link opens the same card. A second member sees a test edit. |
| [Agent review](user-guide/agent-practice.md) | A scoped key can read the board. A gated change waits for a decision. |
| [Observability](admin/monitoring.md) | Fresh requests appear and retained history opens. |
| Help | When configured, links open the right site, language and section. |

Record the backup ID, target version, elapsed time and results. Resume
traffic only after the required checks pass. If a migration is incompatible
with the prior version, restore the matching data and configuration together
using [the rollback procedure](runbooks.md#upgrade-rollback).
