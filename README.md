# Janosik

<a href="https://www.youtube.com/watch?v=XFWTuXAjcTQ">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/night.webp">
  <img src="./.github/readme/day.webp" alt="Janosik. Agents do the work. You make the call. Watch the 25-second demo." width="100%">
</picture>
</a>

**Kanban for people and AI agents.** Assign a task, review the evidence and decide what the agent can change.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/editions-night.webp">
  <img src="./docs/assets/editions-day.webp" alt="How do you work? Team + AI with Janosik, or Solo + AI with Janosik Lite." width="100%">
</picture>

| Janosik | Janosik Lite |
| --- | --- |
| Agents take tasks and your team reviews the results. Host shared boards with roles and admin tools on your own Docker server. | Work with AI on your own computer without Docker. Edit your boards offline and connect a local model for offline AI. |
| **[Self-host Janosik](#self-hosting-with-docker-production)** | **[Download Janosik Lite](https://github.com/VitalyTolstik/janosik/releases/tag/desktop-v1.1.62)** · [Watch the tutorial](https://youtu.be/o_hlcKqmLuE) |

[MCP and skill](#working-with-ai-agents) · [Architecture](#architecture) · [About the author](#about-the-author) · [Documentation](#documentation) · [Lite guide](./docs/lite.md) · [YouTube](https://www.youtube.com/channel/UCiv93ni1RPCllFjELGbsbyw)

[![Latest release](https://img.shields.io/github/v/release/VitalyTolstik/janosik?filter=v*)](https://github.com/VitalyTolstik/janosik/releases/latest)
[![@janosik/mcp on npm](https://img.shields.io/npm/v/%40janosik%2Fmcp)](https://www.npmjs.com/package/@janosik/mcp)
[![License](https://img.shields.io/badge/license-AGPL--3.0%2B-blue)](./LICENSE)

## Why Janosik?

When an agent says a task is done, what did it actually check? In Janosik, the answer stays on the card. Your team can see who took the task, what passed and which change still needs a decision.

[Watch the demo on YouTube (25 seconds)](https://www.youtube.com/watch?v=XFWTuXAjcTQ). Follow `RW-001` on a board that requires approval before an agent can move a card to **Done**.

- `00:00` The agent claims the task and records two sign-up checks.
- `00:06` It proposes moving one card from Code review to Done.
- `00:11` The board administrator reviews and approves that exact move.
- `00:15` The agent applies the plan. Open **Agents → Runs** to inspect the command.

## Janosik Lite

The desktop app runs its own backend. It stores boards in SQLite and attachments in your local profile folder. You can work on your own or connect an agent through the app’s local HTTP MCP endpoint. Offline AI requires a separate local model.

[Download Janosik Lite 1.1.62](https://github.com/VitalyTolstik/janosik/releases/tag/desktop-v1.1.62) or [run Lite from source](./docs/lite.md#run-from-source). The app is named **Janosik** after installation.

- Windows x64 — [EXE](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_x64-setup.exe) · [MSI](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_x64_en-US.msi)
- macOS Apple Silicon — [DMG](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_aarch64.dmg)
- Linux x64 — [DEB](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_amd64.deb) · [AppImage](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_amd64.AppImage)

See the [Lite guide](./docs/lite.md) for signing information, offline use and agent setup.

[![Watch the complete Janosik Lite tutorial on YouTube. 44 chapters in 1 hour and 4 minutes, with English captions.](./docs/assets/lite-tutorial.webp)](https://youtu.be/o_hlcKqmLuE)

[00:16&nbsp;First&nbsp;board](https://youtu.be/o_hlcKqmLuE?t=16) &ensp; [10:57&nbsp;Epics](https://youtu.be/o_hlcKqmLuE?t=657) &ensp; [35:26&nbsp;Workflow&nbsp;matrix](https://youtu.be/o_hlcKqmLuE?t=2126) &ensp; [40:46&nbsp;MCP&nbsp;setup](https://youtu.be/o_hlcKqmLuE?t=2446) &ensp; [48:02&nbsp;Approvals](https://youtu.be/o_hlcKqmLuE?t=2882)

<details>
<summary>Compare Janosik and Janosik Lite</summary>

| | Janosik | Janosik Lite |
| --- | --- | --- |
| People | Team members with roles | One local profile |
| Setup | Browser and Docker server | Desktop app with a built-in backend |
| Storage | PostgreSQL on your server | SQLite and files on your computer |
| Connectivity | Requires access to your server | Read and edit boards offline |
| Agents | [MCP over stdio or HTTP](./mcp/README.md) | [Local MCP over HTTP](./docs/lite.md#connect-an-agent) |
| Source | [Server](./backend) | [Desktop](./src-tauri) |

</details>

## Which actions need your approval?

Open **Board settings → Agents & automation**. You can let an agent edit a card, require approval to finish it and block deletion entirely.

[![Your board. Your rules. Watch how the board blocks a deletion.](./docs/guide/media/janosik-rules.webp)](https://www.youtube.com/watch?v=GfoJ2cgMJcs)

[Watch the approval demo on YouTube (20 seconds)](https://www.youtube.com/watch?v=GfoJ2cgMJcs)

Here’s how we configured the demo board for `RW-001` with **Trusted CI** off.

- **Move to Done → Require approval.** The card stays in Code review until a board admin approves the exact plan and the agent applies it.
- **Destructive actions → Block completely.** The API refuses deletion, even for a Trusted CI key.
- **Change the board workflow → Require approval.** Even an agent with an Admin key must ask before changing the rules.

Trusted CI keys can skip approval prompts. Keep Trusted CI off for interactive agents. [See how the API enforces these rules.](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/backend/src/auth/token-scope.ts#L440-L472)

## Working with AI agents

The [Janosik skill](./skills/janosik/README.md) guides an agent through the work, from reading acceptance criteria to handing a card back for review.

- **Janosik Lite** — Open **Agents → API keys** and [connect your client](./docs/lite.md#connect-an-agent) to the local HTTP endpoint shown in the app.
- **Self-hosted Janosik** — Connect through the [MCP server or HTTP gateway](./mcp/README.md). The steps below cover the server edition.

- **Limit access.** Give each agent its own key. Choose a board, scope and expiration. A key can only use permissions its owner already has.
- **Set the rules.** Choose which actions require approval. An agent can request a decision over MCP. Only a board administrator can approve it in the browser.
- **Stay in control.** Pause writes for a session, a key or the whole board. Inspect a run and preview conflicts before rolling back its changes.

<details>
<summary>Connect a stdio client to self-hosted Janosik and try a first task</summary>

Use Node.js 24. Under **Account → API keys**, create a key for a test board. Choose Observer for this read-only exercise. Store the key in your client’s secret store.

Configure a stdio server with this command.

~~~sh
npx -y @janosik/mcp@latest
~~~

Set `JANOSIK_URL` to the instance origin, `JANOSIK_APP_BASE` to `/app` for Docker, and supply `JANOSIK_TOKEN` from your secret store. Install the entire skill folder, including its references.

> Read the first available card on my board. Summarize the acceptance criteria and identify any blockers. Leave the board unchanged.

[Client examples](./mcp/README.md#connect-a-client) · [First approval walkthrough](./docs/agent-launch.md)

</details>

## One board, four views

Group cards into epics, link dependencies and assign work. Use Calendar to plan deadlines, Table to scan priorities and Watch to follow activity across the board.

<a href="./docs/guide/screens/board/en-board.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/guide/screens/board/en-dark-board.webp">
  <img src="./docs/guide/screens/board/en-board.webp" alt="Release workspace with an epic, assigned cards and a review column." width="100%">
</picture>
</a>

[Board](./docs/guide/screens/board/en-board.webp) · [Calendar](./docs/guide/screens/board/en-calendar.webp) · [Table](./docs/guide/screens/board/en-table.webp) · [Watch](./docs/guide/screens/board/en-watch.webp)

- **Coordinate.** Share permanent card links, discuss results in comments and follow mentions in your inbox.
- **Manage flow.** Limit work in progress, control transitions and require completed checklists before review.
- **Run your instance.** Manage accounts, inspect live connections and trace a request through the [local journal](./docs/local-log-journal.md).

## Self-hosting with Docker (production)

These instructions cover the server edition. [Janosik Lite](./docs/lite.md) runs without Docker. The Docker installation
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

<details>
<summary>Configuration and optional documentation</summary>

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
and recreate the app service to enable help links and the return link on both sign-in screens. Clear it to hide these links.
For backup and recovery keep the [local runbook](./docs/runbooks.md) with the release.

</details>

## Architecture

In self-hosted Janosik, people work in a React app and agents connect over MCP. Both send board edits through the same command API. A shared TypeScript reducer keeps the browser’s optimistic updates consistent with the server.

<picture>
<source media="(prefers-color-scheme: dark)" srcset="./.github/readme/arch-dark.svg">
<img src="./.github/readme/arch-light.svg" alt="The React app and MCP server send edits to the Janosik API. The API checks permissions and board rules and streams updates to the app over SSE. PostgreSQL stores board data, Redis handles queues and events, and SQLite stores the local journal." width="100%">
</picture>

The API validates permissions and board rules, commits changes to PostgreSQL and streams updates to connected browsers. Comments, attachments and access management have their own REST endpoints.

[Shared model](./shared/src/store) · [Command API](./backend/src/commands) · [OpenAPI](./contracts/openapi.yaml) · [Compose stack](./docker-compose.yml)

## Engineering decisions

Three cases show how Janosik handles competing actions. The code and tests below are pinned to [v1.0.0](https://github.com/VitalyTolstik/janosik/tree/78c1af15c2e310ed02ba65fdeb85342f37a72631).

### Two agents pick up the same card

The API checks ownership inside the transaction that records the claim. A competing claim fails while the lease is active. If the first agent disappears, the lease expires and work can continue.

[PR #121](https://github.com/VitalyTolstik/janosik/pull/121) · [Claim guard](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/backend/src/commands/commands.service.ts#L3021-L3078) · [Lease tests](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/backend/test/card-claim.e2e-spec.ts#L167-L186)

### A command changes after approval

Approval covers a specific plan. Before applying it, the API recalculates the plan hash. Changing a command or its ID invalidates the approval. The reviewer can inspect the new plan before anything changes.

[PR #290](https://github.com/VitalyTolstik/janosik/pull/290) · [Plan validation](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/backend/src/plans/plans.service.ts#L240-L260) · [Changed command test](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/backend/test/agent-control-approval-security.e2e-spec.ts#L379-L465)

### A teammate edits the card before rollback

Janosik checks for conflicts again under the board lock. If reverting the run would overwrite a teammate’s later edit, the rollback stops and preserves their work.

[PR #284](https://github.com/VitalyTolstik/janosik/pull/284) · [Revert checks](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/backend/src/runs/runs.service.ts#L358-L399) · [Later edit test](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/backend/test/runs.e2e-spec.ts#L1127-L1181) · [Concurrency test](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/backend/test/runs.e2e-spec.ts#L1563-L1624)

<details>
<summary>Local load tests and their limits</summary>

In a local test on 14 December 2026, 100 simulated agents completed 601 cycles on a single board. Each cycle included picking a card, claiming it, commenting and moving it. At one cycle per agent every 20 seconds, the 95th percentile for a move request was 142 ms. With 500 agents writing continuously across 20 boards, it rose to 5.09 seconds.

The generator and services shared a machine with 16 logical CPUs. The test used API revision `47e6aa9b` and raised rate limits. These measurements cover the HTTP API. Production capacity and end-to-end MCP latency depend on the deployment and workload.

[Setup and results](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/docs/agent-capacity.md) · [Raw data](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/docs/agent-capacity-results.json) · [Reproduce the test](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/scripts/perf/README.md)

</details>

## About the author

**[Vitali Toustsik](https://github.com/VitalyTolstik) · Creator & Maintainer**

I'm a QA Automation Engineer with six years of experience and the sole creator of Janosik.

I started building Janosik for my own development workflow. As I began working with multiple AI coding agents, I needed a way to coordinate their work, review proposed changes, and verify results before accepting them.

My background in test automation shaped how I designed the product. Every task should have clear acceptance criteria. Every significant change should be traceable. And when something goes wrong, there should be a way to understand what happened and recover safely.

I define the product direction, architectural requirements, user experience, and quality standards. I delegate implementation to AI coding agents while retaining responsibility for technical decisions, verification, and releases.

## Built with Janosik

**Janosik is developed using Janosik itself.**

AI agents pick up tasks through MCP, follow the project's workflow, record evidence, and submit changes for review. I use the same board to prioritize work, coordinate agents, review results, and decide what ships.

One example is [PR #457](https://github.com/VitalyTolstik/janosik/pull/457). It brought together 24 tasks to improve the MCP server and the skill that guides agents on this project. The [skill](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/skills/janosik/SKILL.md) now explains how to resume work after a lost connection and how to hand a completed task back for review.

## Documentation

Janosik 1.1.61 includes [English](./docs/guide/en/README.md) and [Russian](./docs/guide/ru/README.md) guides and uses `@janosik/mcp@1.1.61`. The [installer](./install.sh) follows the latest stable [application release](https://github.com/VitalyTolstik/janosik/releases/latest).

- **Use Janosik** · [Getting started](./docs/guide/en/getting-started.md) · [User guide](./docs/guide/en/user-guide/index.md) · [Administration](./docs/guide/en/admin/index.md)
- **Use Janosik Lite** · [First launch](./docs/lite.md) · [Update Lite](./docs/lite.md#update-lite) · [Connect an agent](./docs/lite.md#connect-an-agent) · [Move a board](./docs/lite.md#move-a-board)
- **Connect an agent** · [MCP server](./mcp/README.md) · [Install the skill](./skills/janosik/README.md) · [First task](./docs/agent-launch.md)
- **Operate a server** · [Self-hosting](./docs/SELF-HOSTING.md) · [Backup and recovery](./docs/runbooks.md) · [Changelog](./CHANGELOG.md)

<a href="https://www.youtube.com/channel/UCiv93ni1RPCllFjELGbsbyw">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/youtube-dark.webp">
  <img src="./docs/assets/youtube-light.webp" alt="Visit Janosik on YouTube for setup guides and AI agent demos." width="100%">
</picture>
</a>

## Community and support

For public questions, bug reports and feature requests, [open an issue](https://github.com/VitalyTolstik/janosik/issues/new/choose). For private inquiries or collaboration, email [janosik.support@gmail.com](mailto:janosik.support@gmail.com). For security concerns, follow the [private reporting instructions](./SECURITY.md).

Contributions are welcome. Read the [contributor guide](./CONTRIBUTING.md) for development setup, tests and commit sign-off. See the [contribution history](https://github.com/VitalyTolstik/janosik/graphs/contributors), including automated dependency updates.

[AGPL-3.0-or-later](./LICENSE) · © 2026 Vitali Toustsik · [Trademark policy](./TRADEMARK.md)

<details>
<summary>Run the server edition from source and set up a master account</summary>

## Quick start

For the desktop app, see [Run Lite from source](./docs/lite.md#run-from-source). For the server edition, use Node.js **24** (pinned in `.nvmrc`), npm and Docker Compose v2. Run the following in a fresh checkout.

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

</details>

<details>
<summary>MCP configuration, repository layout and contributor guide</summary>

## Drive it from an AI agent (MCP + skill)

1. Under **Account → API keys**, create a key for one agent on one board.
   Use Observer for a read-only summary, Worker for ordinary updates, Reviewer
   for entering Done or Admin for board administration. The owner's board
   role, read-only setting, workflow and approval rules still apply. Set an
   expiry. Keep the key in the client's secret store.
2. For Janosik 1.1.61, use Node.js 24 and configure the stdio client to run
   `npx -y @janosik/mcp@1.1.61`. For a [local build](./mcp/README.md#quick-start),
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
| [src-tauri](./src-tauri) | Janosik Lite desktop shell, Rust backend, SQLite storage and local MCP endpoint. |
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

The [video workspace](./video/README.md) contains the capture and rendering tools.
The [public guides](./docs/guide/en/README.md) and their media live in this
repository. Keep raw recordings and credentials out of published files.

Run `npm run docs:export -- /tmp/janosik-snapshot` in a clean checkout with a
new output directory. Review the revision and follow the
[release handoff](./docs/runbooks.md#release-handoff).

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

</details>

## License

The self-hosted Docker image uses [FFmpeg from Debian Bookworm](https://packages.debian.org/bookworm/ffmpeg).
To identify the corresponding source version for an image, run
`docker run --rm --entrypoint dpkg-query IMAGE -W -f='${source:Version}' ffmpeg`.
Download that version from the [Debian FFmpeg source archive](https://snapshot.debian.org/package/ffmpeg/).
The image includes Debian’s FFmpeg copyright and license information under `/usr/share/doc/ffmpeg/`.

[AGPL-3.0](./LICENSE) © 2026 Vitali Toustsik

You may use, self-host, fork and modify the code, including commercially. See
[LICENSE](./LICENSE) for the full AGPL-3.0 terms. In particular, if you run a
modified version as a network service, the license requires you to offer its
source code to the people using that service.

**Trademarks.** The license covers the code, not the name. "Janosik" and the
feather mark identify this project; forks are welcome but must not present
themselves as the official Janosik or its hosted service — see
[TRADEMARK.md](./TRADEMARK.md).
