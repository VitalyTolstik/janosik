# Contributing to Janosik

Thanks for wanting to help. This is a small, opinionated project — a self-hosted
Kanban board for a swarm of AI agents. Bug reports, docs fixes and focused pull
requests are all welcome.

## Licence and the DCO

Janosik is released under the [AGPL-3.0](./LICENSE). By contributing you agree
that your contribution is licensed under the same terms (**inbound = outbound**),
and you keep the copyright to your work.

We ask every commit to be **signed off** under the
[Developer Certificate of Origin](https://developercertificate.org/) (DCO). It is
a one-line statement that you wrote the change (or have the right to submit it).
Add it with:

```bash
git commit -s -m "fix: stop the column from jumping on drag"
```

That appends a trailer:

```
Signed-off-by: Your Name <you@example.com>
```

Use your real name and a reachable email. If you forget, `git commit --amend -s`
fixes the last commit; for several commits, `git rebase --signoff main`.

> Why the DCO? It keeps the project's licensing unambiguous. Without a sign-off
> on a contribution, the project can no longer be relicensed — so please do not
> merge pull requests that lack one.

## Set up

This is an **npm-workspaces monorepo**: one `npm ci` at the root installs
every package (`ui`, `backend`, `shared`, `mcp`, `e2e`, `video`, `brand`). The rule of
thumb: **`shared` is a library; `ui` and `backend` are programs that use it.**

```bash
npm ci
npm run dev          # UI dev server on http://localhost:5173
```

Worktrees that symlink the same `node_modules` may also share Vite's dependency
cache. Stale prebundles were suspected in a dev-only admin calendar failure.
If it happens after switching worktrees or changing dependencies, stop that dev
server and restart it with `npm run dev -w ui -- --force`. This rebuilds the dev
prebundles. The production build uses its own bundled assets, and the admin
due-date editor can fall back to native input if its calendar fails at runtime.

The dev UI runs in **server mode** — it talks to the API, so it shows a
**sign-in screen** until you have an account; `npm run dev` alone does not show a
board. In server mode (accounts, shared boards, realtime) you also need
PostgreSQL. Configure the API **before** starting the database: the dev compose
file reads `POSTGRES_*` from `backend/.env`.

```bash
test -e backend/.env || cp backend/.env.example backend/.env
```

Set a new `JWT_SECRET` in `backend/.env` with `openssl rand -hex 32` if it is empty.
Use separate databases for development and tests. The local Compose stack
creates `janosik_test` when it initializes a fresh PostgreSQL volume.

```bash
docker compose --env-file backend/.env -f backend/docker-compose.yml up -d --wait
npm run prisma:deploy -w backend
npm run build:backend
npm run start -w backend                             # API on :3000
```

With the default `backend/.env.example` settings, create the first master
from the repository root with `npm run admin:create -w backend -- --email me@example.com`.
Sign in at <http://localhost:5173/admin> and choose **Users → Create user**.
Open the user's details and choose **Actions → Verify email** for an address you control.
Sign in with the board account at <http://localhost:5173/>.

Public guides and the website have their own repository. Leave `DOCS_BASE_URL`
empty for local development. Keep [OpenAPI](contracts/openapi.yaml), MCP and
[offline recovery](docs/runbooks.md) current with the code. See the
[release handoff](docs/runbooks.md#release-handoff) to refresh the public guides.

See the [setup guide for your OS](./docs/INSTALL-BY-OS.md#from-source-all-platforms)
for local development. For Docker, follow the [self-hosting guide](./docs/SELF-HOSTING.md)
and its [first account instructions](./docs/SELF-HOSTING.md#3-first-run-account-registration-master-panel).

### Local master accounts

The master panel and the board use separate accounts. Run these commands
from the repository root with `backend/.env` pointing to your development
database. The first master becomes the owner. Later accounts are operators
unless you pass `--owner` to `admin:create`.

```bash
npm run admin:list -w backend
npm run admin:create -w backend -- --email ops@example.com --display-name "Ops"
npm run admin:passwd -w backend -- --email ops@example.com
```

Use the hidden password prompt. For automation, supply `ADMIN_PASSWORD`
through the job’s private environment. A password reset revokes the
account’s sessions. Run `npm run admin:create -w backend -- --help` for all options.

### Preview help links and email

When the site runs locally on port 4321, use `VITE_DEV_SITE_PORT=4321 npm run dev`
to preview links from the sign-in screens. Production builds use `DOCS_BASE_URL`.

To test email with the API running on the host, start Mailpit locally.

```bash
docker run --rm -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit
```

In the master panel, open **Settings → Email service** and choose
**Mailpit (sandbox)**. Send a test message and check the
[local inbox](http://localhost:8025/). The preset uses `localhost:1025`,
so an API running in a container needs a reachable SMTP address instead.

## Before you push

**Before running backend tests**, create a disposable database such as
`janosik_test`. Set `TEST_DATABASE_URL` in `backend/.env` or export it in
the test shell. Confirm that it points to a different database from
`DATABASE_URL`. Tests delete data.

Run with `NODE_ENV=test`. Check the shell, `backend/.env`, `backend/.env.test`
and `backend/.env.local` first. The migration script uses the shell and
`backend/.env`. The API loads all three files in order, and later values
override the shell. Stop if the test URL is missing, any test URLs disagree
or a file changes the mode. Either process could use the app database.

Start with tests for the modules you changed. Pull requests run
[fast checks and CodeQL](scripts/ci/README.md#pull-requests). The full
suite runs nightly, on demand and before publication. For a local full
run, install [Playwright Chromium](e2e/README.md) and run these checks
from the repository root.

```bash
npm run lint
npm run format:check      # `npm run format` to fix
npm test                  # UI, shared, brand and MCP
NODE_ENV=test npm run test:backend  # Jest + Supertest on the disposable database
npm run test:docker -w e2e -- tests/app  # Docker + Playwright Chromium
npm run build
npm run size -w ui
```

Other workspaces have their own checks (`npm run openapi:check`,
`npm run typecheck -w video`, …) — run the ones that touch what you changed.

## Conventions

- **Branches:** work off `main` in `feat/<slug>`, `fix/<slug>` or `chore/<slug>`.
  Open a pull request and let CI run; a maintainer merges.
- **Commits:** short, imperative, conventional-style subject
  (`feat: …`, `fix: …`, `docs: …`).
- **Contract first:** change the data model, a board operation, validation or an
  API type in `@janosik/shared` first — both `ui` and `backend` compile against
  it, so the change lands once.
- **i18n:** every new UI string lands in both `src/locales/en` and
  `src/locales/ru` in the same commit.
- **Design tokens:** never hard-code colours; use the variables in
  `src/index.css`.
- **Tests:** Use Vitest and React Testing Library for UI behavior, Jest and
  Supertest with isolated PostgreSQL for API behavior, and Playwright for
  browser flows that exercise the integrated application.

## Reporting bugs and proposing changes

Open a GitHub issue with what you expected, what happened, and how to reproduce
it (version/commit, self-hosted or local mode, browser). For anything larger than
a bug fix, open an issue to agree on the approach before writing code.

By participating you agree to keep the discussion respectful and on topic.
