# Janosik

A self-hosted Kanban board where people and AI agents work on the same tasks.
Ask an agent to check a card, review the evidence and decide whether it can
move the card to Done. Keep the discussion, the decision and the resulting
change on the board.

[![React](https://img.shields.io/badge/React-18-61dafb?logo=react&logoColor=white)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Vite](https://img.shields.io/badge/Vite-8-646cff?logo=vite&logoColor=white)](https://vite.dev)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind-v4-38bdf8?logo=tailwindcss&logoColor=white)](https://tailwindcss.com)
[![NestJS](https://img.shields.io/badge/NestJS-11-e0234e?logo=nestjs&logoColor=white)](https://nestjs.com)
[![CI](https://github.com/VitalyTolstik/janosik/actions/workflows/ci.yml/badge.svg)](https://github.com/VitalyTolstik/janosik/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](./LICENSE)

[Install Janosik](#self-hosting-with-docker-production) ·
[Connect an agent](#drive-it-from-an-ai-agent-mcp--skill) ·
[Run from source](#quick-start) ·
[English guides](https://github.com/VitalyTolstik/janosik-site/tree/main/src/content/docs/docs) ·
[Документация](https://github.com/VitalyTolstik/janosik-site/tree/main/src/content/docs/ru/docs)

[![Release workspace with an epic, assigned cards and a review column](https://raw.githubusercontent.com/VitalyTolstik/janosik-site/main/public/screens/board/en-board.webp)](https://github.com/VitalyTolstik/janosik-site/blob/main/public/screens/board/en-board.webp)

## Documentation 1.0.0

This branch targets Janosik 1.0.0, including the MCP package and skill.
Check the [published releases](https://github.com/VitalyTolstik/janosik/releases)
before choosing an image. The installer uses the latest stable release.

| I want to… | Start here |
| --- | --- |
| Run Janosik | [Self-hosting](./docs/SELF-HOSTING.md) · [Downloads](https://github.com/VitalyTolstik/janosik/releases) |
| Connect an AI agent | [MCP server](./mcp/README.md) · [Janosik skill](./skills/janosik/README.md) · [First task](./docs/agent-launch.md) |
| Build an integration | [OpenAPI contract](./contracts/openapi.yaml) · [User and administrator guides](https://github.com/VitalyTolstik/janosik-site/tree/main/src/content/docs/docs) |

## What you can do

- **Plan a release.** Start with a blank board or an example. Group cards into
  epics, assign work, add deadlines, link dependencies and record acceptance
  checks. Switch between Board, Calendar, Table and Watch. Save recurring
  filters in your browser and share a link such as `?cardKey=RW-001` or
  `?epicKey=EP-1` with a board member.
- **Collaborate.** Invite members, set roles, follow comments and mentions
  through the inbox and control public read-only links. Set work-in-progress
  limits and workflow conditions. English and Russian are built in.
- **Delegate a task.** Give an agent a scoped API key. Watch its session,
  review a proposed plan and approve or reject it in the browser. Inspect
  the resulting run, check for conflicts before rollback and pause writes
  when needed. [Launch checklist](./docs/agent-launch.md) ·
  [Проверка агентов](./docs/agent-launch.ru.md).
- **Operate your instance.** Manage accounts, limits and email in a separate
  master console. Follow live connection metrics, inspect the audit trail
  and correlate events in the [private journal](./docs/local-log-journal.md).
  Keep [backups](./docs/runbooks.md) of PostgreSQL, uploads and the journal.

## Self-hosting with Docker (production)

Janosik runs in a browser and needs a running server. The Docker installation
works on Linux, macOS (Intel and Apple Silicon), and Windows with Docker Desktop
and WSL2. Docker downloads Linux `amd64` or `arm64` images. Use Compose or the installer below. GitHub source archives require a separate build.

For a local trial on Linux, macOS or WSL with Docker, Compose, curl and OpenSSL
installed, download and run the installer:

```bash
curl -fsSLO https://raw.githubusercontent.com/VitalyTolstik/janosik/main/install.sh && bash install.sh
```

It creates `janosik/.env` with unique secrets, starts the stack bound to
`127.0.0.1:3210`, and prints the app URL. Set `JANOSIK_INSTALL_PORT` or
`JANOSIK_INSTALL_DIR` before running the script to change the local port or
directory. It pins the Compose file and image to the latest stable GitHub
release and refuses to overwrite an existing configuration.
The installer enables one-time account bootstrap without SMTP. On this fresh
instance, open `/app/` and choose **Create account**. After setup, turn off
`ALLOW_BOOTSTRAP_USER` and `ALLOW_REGISTRATION` in `.env` and run
`docker compose up -d`. Installation requires a published stable release and image.
For a public deployment use HTTPS and the production instructions below.

For a manual install, run `export RELEASE=TAG`, replacing `TAG` with a tag from
[GitHub Releases](https://github.com/VitalyTolstik/janosik/releases).
Use the matching Compose file, environment template and image. Configure HTTPS,
`PUBLIC_ORIGIN`, secure cookies and the number of trusted proxy hops before
exposing the app publicly.
See [Self-hosting](./docs/SELF-HOSTING.md) and
[OS-specific setup](./docs/INSTALL-BY-OS.md).

```bash
: "${RELEASE:?Set RELEASE to a published tag}"
set -e
umask 077
mkdir janosik-trial
cd janosik-trial
curl -fsSLo docker-compose.yml "https://raw.githubusercontent.com/VitalyTolstik/janosik/$RELEASE/docker-compose.yml"
curl -fsSLo .env "https://raw.githubusercontent.com/VitalyTolstik/janosik/$RELEASE/.env.example"
printf '\nJANOSIK_TAG=%s\n' "$RELEASE" >> .env
```

Edit `.env` before continuing. Set `JWT_SECRET` to the output of
`openssl rand -hex 32`, choose a unique `POSTGRES_PASSWORD` and set
`PUBLIC_ORIGIN` to the public address. Keep `COOKIE_SECURE=true` behind HTTPS.
Only use `false` for a local HTTP trial. Set `APP_BIND_ADDRESS=127.0.0.1`
for local use or a reverse proxy running directly on this host. Otherwise
Compose publishes the app on all interfaces by default.
The app applies migrations on startup.

```bash
docker compose up -d --wait
```

Without SMTP or bootstrap, create a **master (platform admin)** account first:

```bash
docker compose exec app node /app/backend/scripts/admin-cli.cjs create --email me@example.com
# (hidden password prompt; the first master becomes OWNER)
docker compose exec app node /app/backend/scripts/admin-cli.cjs list
# then sign in at PUBLIC_ORIGIN/app/admin
```

In the master panel, choose **Users → Create user**. Open the user's details
and **Verify email** for an address you control. Sign in with that board
account at `PUBLIC_ORIGIN/app/` (by default `http://localhost:3000/app/`).
For a private instance, set `ALLOW_REGISTRATION=false` in `.env` and run
`docker compose up -d`. [First-run guide](./docs/SELF-HOSTING.md#3-first-run-account-registration-master-panel)

This guide describes the Compose file in this checkout. The installer uses
the latest stable release. In the installation directory, run
`docker compose config --services`. Use the installed tag's guide for routine
maintenance. If the running stack has no `log-journal`, follow the
[upgrade from a stack without a journal](./docs/runbooks.md#upgrading-an-installation-without-a-journal).
**Before starting the 1.0 API**, stop all writers, verify a restorable backup
and [reserve board prefixes](./docs/runbooks.md#board-key-migration) for existing
boards without keys. Use the target Compose file with the matching images.
Check that the `app` service passes `DOCS_BASE_URL` before setting an external help URL.

For the four-service stack, rehearse a restore of the database, uploads and journal before upgrading.
Follow the [upgrade procedure](./docs/runbooks.md#upgrade). Prepare the target
release as `compose.next.yml` and set `JANOSIK_TAG` in `.env.next`. Keep the
running configuration intact until you have verified the final backup.
Janosik does not schedule or verify server backups.

### Configuration in the current source

See [the annotated settings](./.env.example) for the full list and [scaling guide](./docs/SELF-HOSTING.md#scaling-streams-and-multiple-nodes) for multiple replicas.

| Variable | Default | Meaning |
| --- | --- | --- |
| `JWT_SECRET` | — (required) | Access-token signing secret; `openssl rand -hex 32` |
| `DOCS_BASE_URL` | empty | Optional HTTPS site root for help links |
| `PUBLIC_ORIGIN` | `http://localhost:3000` | Public URL users open; builds OAuth callbacks |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | `janosik` / — / `janosik` | Database credentials |
| `COOKIE_SECURE` | `true` | `Secure` cookie flag. Keep `true` behind HTTPS (the API refuses to boot on HTTP in production); set `false` only for a plain-HTTP trial. |
| `ALLOW_REGISTRATION` | `true` | Allow password sign-up when SMTP or one-time bootstrap is available. Set `false` for a private instance. |
| `ALLOW_BOOTSTRAP_USER` | `false` | One-time first-account bootstrap without SMTP; inert after the first user. The local installer enables it. |
| `TRUST_PROXY` | `0` | Reverse-proxy hops (set `1` behind nginx/Caddy/Traefik) |
| `SMTP_*` | unset | Outgoing email. Configure SMTP here or in the master panel. Verification codes stay out of server logs. |
| `PURGE_AFTER_DAYS` | `30` | Retention for the hourly soft-delete sweep |
| `AUDIT_RETENTION_DAYS` | `365` | Retention for the master audit trail (separate, longer window) |
| `DB_CONNECTION_LIMIT` | `10` | Prisma pool size per API process (keeps replicas under `max_connections`) |
| `SLOW_QUERY_MS` | `200` | Log Prisma queries slower than this (0 = off) |
| `POSTGRES_SHARED_BUFFERS` | `256MB` | Postgres `shared_buffers` for the bundled container |
| `POSTGRES_WORK_MEM` | `8MB` | Postgres `work_mem` for the bundled container |
| `POSTGRES_MAX_CONNECTIONS` | `100` | Postgres `max_connections` for the bundled container |

### Optional documentation

The image built from this checkout redirects `/` to `/app/`. It works without a marketing site.
Set `DOCS_BASE_URL` to an external HTTPS site root in the installation's `.env`
and recreate the app service to enable help links. Clear it to hide them.
For backup and recovery keep the [local runbook](./docs/runbooks.md) with the release.

## Quick start

Use Node.js **24** (pinned in `.nvmrc`), npm and Docker Compose v2. Run the following in a fresh checkout.

> Per-OS walkthroughs (macOS, Windows 11, Linux) — both Docker and from-source, with the OS-specific gotchas — live in **[docs/INSTALL-BY-OS.md](./docs/INSTALL-BY-OS.md)**.

### Server mode (accounts + PostgreSQL)

Vite proxies `/api/v1` to port 3000. Start the database and API before opening the sign-in screen.

```bash
npm ci

# 1. Configure the API FIRST — the dev compose file reads POSTGRES_* from
#    backend/.env, so it must exist before `docker compose up`.
test -e backend/.env || (umask 077 && cp backend/.env.example backend/.env)
```

Set `JWT_SECRET` in `backend/.env` to the output of `openssl rand -hex 32`.
Use the separate development and test databases from `backend/.env.example`.
The local Compose stack creates `janosik_test` on a fresh PostgreSQL volume.
Before running backend tests, [check the test environment](./CONTRIBUTING.md#before-you-push).
Use `NODE_ENV=test`. The shell and backend environment files must agree on a
disposable `TEST_DATABASE_URL` separate from `DATABASE_URL`. A missing test URL
or a mode override can cause the suite to delete application data.

```bash

# 2. Start the dev database (container `janosik-postgres`, port 5433)
docker compose --env-file backend/.env -f backend/docker-compose.yml up -d --wait

# 3. Apply migrations and build + start the API (port 3000)
npm run prisma:deploy -w backend
npm run build:backend
npm run start -w backend

# 4. In a second terminal, start the UI; Vite proxies /api to :3000
npm run dev
```

To preview the standalone site alongside Vite, start the site separately and
run `VITE_DEV_SITE_PORT=4321 npm run dev` in the app repository. On a loopback
host this enables localized links back to the site on both sign-in screens.
Help links use this port when the API has no configured documentation URL.
Production builds ignore the development port and use only `DOCS_BASE_URL`.

With the default `backend/.env.example` configuration (no SMTP or bootstrap),
self-service password registration is unavailable. From the repository root
run `npm run admin:create -w backend -- --email me@example.com` to create the
first master. Sign in at `http://localhost:5173/admin` (the Vite dev URL), go to
**Users → Create user**, and open the user's details to **Verify email** for
an address you control. Then sign in with the board account at
`http://localhost:5173/`.

### Enabling outgoing email for self-service signup

**Email delivery is off by default.** The API can start without SMTP.
For self-service password signup, configure email in the
master panel or through the `SMTP_*` environment variables. A local install
with one-time bootstrap enabled can create its first board account without SMTP.

To send mail, open **Settings → Email service** in the master panel
(`/app/admin/settings?tab=email` on the self-host image), pick a preset, enter
the credentials, enable delivery and send a test email. This requires an owner
master account.

- **Gmail / Yandex / Mail.ru** — configure the provider's SMTP settings and use an app password where the provider requires one.
- **Brevo / SendGrid** — transactional email services. SendGrid uses `apikey` as the username and your API key as the password.
- **Custom SMTP** — any host / port / TLS.

**Trying it out locally (Mailpit).** When the API runs directly on the host,
the **Mailpit (sandbox)** preset sends test mail to `localhost:1025` without
credentials. Inside a container, `localhost` points to the container itself.
For local development, start Mailpit and open its web inbox.

```bash
docker run -d --name janosik-mailpit --restart unless-stopped -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit
# open http://localhost:8025, or click "Open the inbox" in the panel
```

## Master panel (platform admin)

The master console has its own accounts and sessions. Use `/app/admin`
on the self-hosted image, or `/admin` on the Vite development server.
Creating a board account cannot grant master privileges. Bootstrap the
first owner from the CLI. Owners can manage other masters in the console.

### Creating a master account (`admin:create`)

Run the commands from the repository root, with backend dependencies installed and `backend/.env` present (its `DATABASE_URL` must point at the same database the API uses).

```bash
# 1. Interactive (recommended) — the password is typed at a hidden prompt
#    twice (it must match), nothing lands in the shell history.
npm run admin:create -w backend -- --email me@example.com
# Password: ********
# Repeat password: ********
# Master account created: me@example.com (owner)   ← first master ⇒ OWNER

# 2. Non-interactive (CI/automation) — password via environment, never argv.
#    `read -s` keeps it out of the shell history too.
read -s ADMIN_PASSWORD && export ADMIN_PASSWORD
npm run admin:create -w backend -- --email ci@example.com
unset ADMIN_PASSWORD

# 3. Explicit role and display name: --owner makes this master an OWNER
#    (without it a second master is created as OPERATOR).
npm run admin:create -w backend -- --email ops@example.com \
  --display-name "Ops" --owner

# 4. Re-key an existing master: sets a new password, revokes every session
#    of that master and clears any lockout. Same password rules.
npm run admin:passwd -w backend -- --email me@example.com

# 5. Who exists: email, role, display name, last login, disabled/locked
#    flags. No secrets are ever printed.
npm run admin:list -w backend
# me@example.com  owner  -  never logged in

# Full reference, straight from the CLI:
npm run admin:create -w backend -- --help
```

Rules worth knowing:

- **Password**: 8–100 characters. There is deliberately **no `--password` flag** — a password in `argv` leaks into `ps` output and shell history. Without a TTY and without `ADMIN_PASSWORD` the CLI refuses to run.
- **Role**: the **first** master in an empty database becomes `OWNER` automatically; every later CLI master is `OPERATOR` unless `--owner` is passed. Owners can add/block/reset masters right in the panel (**Masters** page); operators have full data access but cannot manage masters, so a stolen operator session cannot escalate.
- **Email** is required and normalized to lowercase; creating a duplicate fails with a hint to use `admin:passwd`.
- **Audit**: every create/re-key writes an `AdminAuditLog` row (`via: "cli"`), visible on the panel's **Audit** page.

## Questions and support

[Search existing questions](https://github.com/VitalyTolstik/janosik/issues?q=is%3Aissue+label%3Aquestion)
or [choose a question or bug report](https://github.com/VitalyTolstik/janosik/issues/new/choose).
Issues are public. Use the [private reporting instructions](./SECURITY.md)
for security concerns.

## Drive it from an AI agent (MCP + skill)

1. Under **Account → API keys**, create a key for one agent on one board.
   Use Observer for a read-only summary, Worker for ordinary updates, Reviewer
   for entering Done or Admin for board administration. The owner's board
   role, read-only setting, workflow and approval rules still apply. Set an
   expiry. Keep the key in the client's secret store.
2. For Janosik 1.0.0, use Node.js 24 and configure the stdio client to run
   `npx -y @janosik/mcp@1.0.0`. For a [local build](./mcp/README.md#quick-start),
   use `node` with the absolute path to `mcp/dist/index.js`.
   Set `JANOSIK_URL` to the instance origin, for example
   `http://localhost:3210`, `JANOSIK_APP_BASE=/app` for the self-hosted UI
   and `JANOSIK_TOKEN` to the key. For Vite, use the API origin
   `http://localhost:3000`, `JANOSIK_PUBLIC_ORIGIN=http://localhost:5173`
   and an empty app base. [Client examples and HTTP gateway](./mcp/README.md).
3. Install the entire [janosik skill folder](./skills/janosik/README.md),
   including its references. Ask the agent to read the card first.

> Read RW-001. Summarize the acceptance criteria. Once authorized, check the
> sign-up form, record test results and move the card to Code review. Leave
> the final decision to the board administrator.

The [skill](./skills/janosik/SKILL.md) describes how to start a session, claim
work, heartbeat, check the workflow and hand off a task. If a move needs
approval, inspect the exact plan in **Agents**. Approval authorizes that plan.
The agent must apply it and verify the resulting card. Check **Runs** for the
result. A board administrator can review rollback conflicts in the browser.
MCP writes do not enter a browser's local undo history.

## Repository layout

Install once at the root with `npm ci`. The workspaces share a lockfile.

| Path | Responsibility |
| --- | --- |
| [ui](./ui) | React, Vite and Tailwind PWA. Board workspace and master console. |
| [shared](./shared) | Pure board reducer, validation, inverse commands, import/export and API types. |
| [backend](./backend) | NestJS, Prisma, PostgreSQL, authentication, event streams and background jobs. |
| [mcp](./mcp) | MCP tools over stdio and Streamable HTTP. |
| [docs](./docs) | Engineering rules, operations runbooks, and planning references. |
| [brand](./brand) | Tokens, icons and shared assets. |
| [video](./video/README.md) | Recording and editing tools for demo media. |
| [e2e](./e2e/README.md) | Playwright and isolated Docker test stacks. |

The standalone [log-journal](./log-journal) service stores rotating SQLite
segments on a private network. The current [Compose stack](./docker-compose.yml)
runs it alongside the app, PostgreSQL and Redis. Use `--profile mcp` to include
the optional HTTP gateway. The static website builds separately.

### How edits reach the board

The UI applies edits optimistically with the shared reducer and sends board
commands to `POST /api/v1/boards/:id/commands`. The API validates the change
and publishes updates over SSE. Comments, attachments and access management
use separate REST operations. Previously cached app assets may reopen offline.
Saving changes requires a server connection.

### Demo and documentation exports

From the repository root, `npm run render:film -w video` renders both edited
homepage films, posters and captions to
`video/artifacts/media/janosik-{en,ru}.{mp4,webp,vtt}`. Inspect the exports
before copying them to the website. Keep raw recordings and credentials out
of the published site.

Run `npm run docs:export -- /tmp/janosik-snapshot` in a clean checkout with a
new output directory. Review the revision before [importing the snapshot in
janosik-site](https://github.com/VitalyTolstik/janosik-site#updating-the-product-snapshot).

## Contributing

1. Work happens in feature branches off `main` — `feat/<slug>`, `fix/<slug>` or `chore/<slug>`; never commit to `main` directly. Open a PR and let CI run.
2. Before pushing, make sure everything is green:

   ```bash
   npm run lint
   npm run format:check
   npm test
   node --test log-journal/*.test.mjs
   npm run openapi:check
   NODE_ENV=test npm run test:backend   # check the disposable test database first
   npm run test:docker -w e2e -- tests/app  # Docker + Playwright Chromium
   npm run build
   npm run size
   ```

3. UI unit and component tests use Vitest + React Testing Library. Backend end-to-end tests use Jest + Supertest against PostgreSQL. CI also runs the Playwright suites in bundled Chromium against disposable Docker stacks, sharded across board, admin, no-mail and security jobs. New browser coverage goes in `e2e/tests/app` or `e2e/tests/admin`; see [e2e/README.md](./e2e/README.md).
4. New UI strings land in both `ui/src/locales/en` and `ui/src/locales/ru` synchronously; colors come only from the design tokens in `ui/src/index.css`.
5. Change the data model, a board operation, validation or an API contract in `@janosik/shared` first — both `ui` and `backend` compile against it.
6. Follow the [engineering rules](./docs/engineering.md) and check the [OpenAPI contract](./contracts/openapi.yaml) when changing the API.
7. By submitting a pull request you agree that your contribution is licensed under the [AGPL-3.0 License](./LICENSE), the same terms as the rest of the project.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the full guide — dev setup, the gate commands, and the required DCO sign-off (`git commit -s`).

---

## License

[AGPL-3.0](./LICENSE) © 2026 Vitali Toustsik

You may use, self-host, fork and modify the code, including commercially. See
[LICENSE](./LICENSE) for the full AGPL-3.0 terms. In particular, if you run a
modified version as a network service, the license requires you to offer its
source code to the people using that service.

**Trademarks.** The license covers the code, not the name. "Janosik" and the
feather mark identify this project; forks are welcome but must not present
themselves as the official Janosik or its hosted service — see
[TRADEMARK.md](./TRADEMARK.md).
