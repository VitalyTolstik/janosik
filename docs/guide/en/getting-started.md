# Getting started

Invited to a board? Sign in with the invited email address. Verify it if prompted. Open **Inbox → Access** and select **Accept**. [Accept a board invitation](user-guide/collaboration.md#invitations).
To run your own instance, choose the installer or a source checkout below.

## Fastest path: the self-host image

Use a fresh directory on Linux, macOS or WSL with Docker, Compose v2, curl
and OpenSSL. Review the [installer](https://github.com/VitalyTolstik/janosik/blob/main/install.sh)
before running it. It selects a published stable release.

```bash
curl -fsSLO https://raw.githubusercontent.com/VitalyTolstik/janosik/main/install.sh && bash install.sh
```

With Docker, Compose, curl and OpenSSL installed, this starts a local trial at
`http://localhost:3210/app/`. It requires a published stable release and image.
The installer enables one-time signup without SMTP. Create your board account,
then turn off `ALLOW_BOOTSTRAP_USER` and close registration. [Self-hosting](self-hosting.md)
covers installation, updates, MCP and HTTPS.

## From source (development)

Use Node.js **24** (`nvm install && nvm use`), npm and Docker Compose v2.
Clone [the application repository](https://github.com/VitalyTolstik/janosik)
and run these commands from its root.

Configure the API **first**, then start the database: the dev compose file reads
`POSTGRES_*` from `backend/.env`, so that file must exist before
`docker compose up`.

```bash
npm ci
test -e backend/.env || (umask 077 && cp backend/.env.example backend/.env)
```

Set `JWT_SECRET` in `backend/.env` using a fresh value from
`openssl rand -hex 32`. Keep the test and development database URLs separate.

```bash
docker compose --env-file backend/.env -f backend/docker-compose.yml up -d --wait
npm run prisma:deploy -w backend
npm run build:backend
npm run start -w backend                             # API on :3000
```

```bash
# In another terminal at the repository root
npm run dev                                          # UI on :5173 (proxies /api → :3000)
```

With the default `backend/.env.example` configuration (no SMTP or bootstrap),
self-service password registration is unavailable. From the repository root
run `npm run admin:create -w backend -- --email me@example.com` to create the
first master. Sign in at `http://localhost:5173/admin` (the Vite dev URL), go to
**Users → Create user**, and open the user's details to **Verify email** for
an address you control. Then sign in with the board account at
`http://localhost:5173/`. See [Self-hosting](self-hosting.md) for the full setup.

### Open the guides

Read the [English](README.md) or [Russian](../ru/README.md) guide here on GitHub.
For a deployment with a separate documentation website, set `DOCS_BASE_URL` to
its HTTPS root. Leave it empty to run Janosik independently.

### Outgoing email is off by default

Password registration requires working email delivery. Configure SMTP before registering
(see [Email service](admin/settings.md) and [Runbooks](runbooks.md)).
For a local sandbox:

```bash
docker run -d --name janosik-mailpit --restart unless-stopped \
  -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit
# SMTP localhost:1025, web inbox http://localhost:8025
```

## Where to go next

- [Self-hosting](self-hosting.md) installs the server and the database, with
  TLS, per-OS Docker instructions and the environment reference.
- [Operations runbooks](runbooks.md) covers backup, restore, upgrade, monitoring
  and troubleshooting.
- [User guide](user-guide/index.md) tours the interface.
- [API reference](api/index.md) documents the HTTP API for scripts and agents.
- [FAQ and troubleshooting](faq.md) answers common questions.
