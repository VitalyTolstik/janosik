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
cp backend/.env.example backend/.env                 # set JWT_SECRET
docker compose --env-file backend/.env -f backend/docker-compose.yml up -d # PostgreSQL on :5433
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

`README.md` has the full walkthrough, including self-hosting with Docker and the
master-admin CLI.

## Before you push

CI runs the same gates. Run them locally first:

```bash
npm run lint
npm run format:check      # `npm run format` to fix
npm test                  # UI, shared, brand and MCP
npm run test:backend      # Jest + Supertest, needs the dev database
npm run test:docker -w e2e -- --pass-with-no-tests # Docker + Google Chrome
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
- **Tests:** UI tests are Vitest + React Testing Library. Browser end-to-end
  tests for single-user flows are intentionally out of scope; the backend e2e
  suite is Jest + Supertest against a real PostgreSQL test database.

## Reporting bugs and proposing changes

Open a GitHub issue with what you expected, what happened, and how to reproduce
it (version/commit, self-hosted or local mode, browser). For anything larger than
a bug fix, open an issue to agree on the approach before writing code.

By participating you agree to keep the discussion respectful and on topic.
