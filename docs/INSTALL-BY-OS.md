# Running Janosik — macOS, Windows 11 and Linux

Two ways to run Janosik:

| | **Docker (recommended)** | **From source (for development)** |
| --- | --- | --- |
| What it is | Prebuilt container: whole app (API + UI) + PostgreSQL + Redis | UI and API development servers with PostgreSQL |
| You need | Docker with Compose v2, curl, OpenSSL | Git, Node.js 22.17+, npm, Docker with Compose v2, OpenSSL |
| Best for | Running Janosik, including self-hosting | Developing Janosik |

Docker images target Linux `amd64` and `arm64`. Docker Desktop runs them on macOS and Windows. For desktop installers without Docker, see [Janosik Lite](./lite.md).

Choose the option that fits your setup. For a **server** (VPS), see the
[self-hosting guide](./SELF-HOSTING.md). This page covers running Janosik on
your own computer.

---

## macOS

### Docker (recommended)

1. Install Docker Desktop (Apple Silicon or Intel) — or Colima if you prefer a
   lighter CLI-only setup:

   ```bash
   brew install --cask docker          # Docker Desktop
   # …or, no GUI:
   brew install colima docker docker-compose && colima start
   ```

   Launch Docker Desktop once (whale icon in the menu bar) and wait until it
   says "Docker Desktop is running".

2. With `curl` and OpenSSL installed, run the [local installer](./SELF-HOSTING.md) in Terminal. It opens `http://localhost:3210/app/` and generates the configuration.

### From source

```bash
brew install node@24
export PATH="$(brew --prefix node@24)/bin:$PATH"
git clone https://github.com/VitalyTolstik/janosik.git
cd janosik
npm ci
# Continue with the API setup below.
```

`npm run dev` starts the UI in **server mode**: it talks to the API and shows a
sign-in screen, so you also need the dev database and API — see
[From source, all platforms](#from-source-all-platforms) below.

---

## Windows 11

Docker Desktop for Windows uses **WSL2**. We recommend running the commands
from an Ubuntu WSL2 shell for the installer.

### Step 0 — one-time setup

1. Install **WSL2** and a distro (Ubuntu): in an admin PowerShell:

   ```powershell
   wsl --install
   ```

   Reboot if asked. Set a Linux username/password when prompted.

2. Install **Docker Desktop for Windows** and, in its settings, enable
   **Use the WSL 2 based engine** and **WSL integration** for your Ubuntu
   distro. Keep Docker Desktop running (whale icon in the tray).

### Docker (recommended)

Open your WSL2 Ubuntu terminal, ensure `curl` and `openssl` are installed, and run the [local installer](./SELF-HOSTING.md). Open <http://localhost:3210/app/> in your browser. The installer is a Bash script; do not run it directly in PowerShell. Keep the installation inside the WSL filesystem, such as `~/janosik`.

### From source

For development, we recommend WSL2 Ubuntu for native Linux tooling and fast
file watching:

```bash
# Use nvm to install a Node.js version supported by the backend.
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source "$HOME/.nvm/nvm.sh"
git clone https://github.com/VitalyTolstik/janosik.git
cd janosik
nvm install                     # reads .nvmrc (Node 24)
npm ci
```

Follow [From source, all platforms](#from-source-all-platforms) to start the
API and UI in separate WSL terminals.

Keep the terminals running while using Janosik. WSL2 is the recommended path.
If you need a native Windows checkout, install Node.js **24**, Git Bash
with OpenSSL and Docker Desktop. Enable permission to create symbolic links
before cloning (Windows Developer Mode can provide this). In Git Bash, clone
into a new directory with symlinks enabled and LF line endings preserved.

```bash
git -c core.symlinks=true -c core.autocrlf=false clone https://github.com/VitalyTolstik/janosik.git
cd janosik
git config core.symlinks true
git config core.autocrlf false
test -d backend/src/shared && ! grep -q $'\r' backend/docker/init-test-db.sh && echo 'Checkout OK'
```

Continue with `npm ci` and the steps below only if you see `Checkout OK`.
Otherwise use WSL2. The API needs the shared directory at runtime and
PostgreSQL runs the initialization script in a Linux container.

---

## Linux

### Docker (recommended)

1. Install Docker Engine + the Compose plugin. The official convenience script
   is the quickest:

   ```bash
   curl -fsSL https://get.docker.com | sh
   sudo usermod -aG docker "$USER"   # then log out and back in
   ```

   Or use your distro's packages (Debian/Ubuntu):

   ```bash
   sudo apt update
   sudo apt install -y docker.io docker-compose-v2
   sudo systemctl enable --now docker
   sudo usermod -aG docker "$USER"
   ```

2. Ensure `curl` and OpenSSL are installed, then run the [local installer](./SELF-HOSTING.md). Open <http://localhost:3210/app/> in your browser.

For access from other devices or a public server, see the LAN and HTTPS instructions in [SELF-HOSTING.md](./SELF-HOSTING.md).

### From source

```bash
# Node via nvm (.nvmrc selects Node 24)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source "$HOME/.nvm/nvm.sh"
git clone https://github.com/VitalyTolstik/janosik.git
cd janosik
nvm install
npm ci
# Continue with the API setup below.
```

---

## From source, all platforms

Use Bash in the repository root after installing dependencies with `npm ci`.
The development UI needs the API and PostgreSQL. Configure the API before
starting Compose, which reads `POSTGRES_*` from `backend/.env`.

```bash
test -e backend/.env || (umask 077 && cp backend/.env.example backend/.env)
```

On first setup, set `JWT_SECRET` in `backend/.env` to the output of
`openssl rand -hex 32`. Keep existing secrets when reusing the file.
Check that `DATABASE_URL` points to the development database. The development
stack binds PostgreSQL to `127.0.0.1:5433` and Redis to `127.0.0.1:6379`.
Keep both ports local.

```bash
docker compose --env-file backend/.env -f backend/docker-compose.yml up -d --wait
npm run prisma:deploy -w backend
npm run build:backend
npm run start -w backend
```

Leave the API running on `3000`. In a second terminal at the repository root,
run `npm run dev` to start the UI. Vite proxies `/api` to the API.

With the default `backend/.env.example` configuration (no SMTP or bootstrap),
self-service password registration is unavailable. From the repository root
run `npm run admin:create -w backend -- --email me@example.com` to create the
first master. Sign in at `http://localhost:5173/admin` (the Vite dev URL), go to
**Users → Create user**, and open the user's details to **Verify email** for
an address you control. Then sign in with the board account at
`http://localhost:5173/`.

**Documentation** is optional. Leave `DOCS_BASE_URL` empty to work offline.
In development Vite serves `/`. The self-host image redirects `/` to `/app/`.
Configure published guides [on the API](./SELF-HOSTING.md#documentation-links)
and review [upgrade and recovery](./runbooks.md) before updating the installation.

**Before running backend tests or test migrations**, check the
[test environment](../CONTRIBUTING.md#before-you-push). Tests delete data.
Set `TEST_DATABASE_URL` in the shell or `backend/.env` to a disposable database
such as `janosik_test`, separate from `DATABASE_URL`. Check `backend/.env.test`
and `backend/.env.local` too. Stop if a file changes the test mode, the test
URL is missing or the settings disagree. In Bash run `NODE_ENV=test npm run test:backend`.
In PowerShell set `$env:NODE_ENV = 'test'` in a dedicated terminal before
running `npm run test:backend`.

**Common commands:** `npm test` (UI, shared, brand and MCP),
`npm run lint`, `npm run build`, `npm run size -w ui`. See the
[contributor checks](../CONTRIBUTING.md#before-you-push) for the full list.

---

## Node version quick reference

| OS | Install Node 22.17+ (repo pins 24) |
| --- | --- |
| macOS | `brew install node@24` or `nvm install` (reads `.nvmrc`) |
| Windows 11 | WSL: `nvm install` (`.nvmrc`) · native: `winget install OpenJS.NodeJS.LTS` or `fnm` |
| Linux | `nvm install` (`.nvmrc`) or distro packages |

The repo selects the Node.js major version in **`.nvmrc`** (currently **24**): run `nvm use`
in the repo root, or `nvm install` once. If the backend complains about the Node
version, check with `node -v` — it must be **22.17 or newer**.
