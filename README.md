# Janosik [![Latest release](https://img.shields.io/github/v/release/VitalyTolstik/janosik?filter=v*)](https://github.com/VitalyTolstik/janosik/releases/latest) [![@janosik/mcp on npm](https://img.shields.io/npm/v/%40janosik%2Fmcp)](https://www.npmjs.com/package/@janosik/mcp) [![License](https://img.shields.io/badge/license-AGPL--3.0%2B-blue)](./LICENSE)

**Your AI agent says it’s done. What did it actually check?**<br>
Janosik is a Kanban board for people and AI agents. Connect your agent over MCP, review its test results on the card and choose who can move the card to **Done**.

[**Download Lite**](https://github.com/VitalyTolstik/janosik/releases/tag/desktop-v1.1.62) · [Run with Docker](#quick-start) · [Connect an agent](#working-with-ai-agents) · [5 levels of control](#five-levels-of-control) · [Docs](#documentation)

<a href="https://youtu.be/XFWTuXAjcTQ">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/night.webp">
  <img src="./.github/readme/day.webp" alt="Janosik. Agents do the work. You make the call. Watch the 25-second demo." width="100%">
</picture>
</a>

## Quick start

| Janosik | Janosik Lite |
| --- | --- |
| Share boards with your team. Manage access and run the server with Docker. | Work on your own computer. Lite stores your boards locally and works offline. |
| [**Self-host Janosik**](#run-with-docker) · [Production setup](#self-hosting-with-docker-production) | [**Download Janosik Lite**](https://github.com/VitalyTolstik/janosik/releases/tag/desktop-v1.1.62) · [Watch the tutorial](https://youtu.be/o_hlcKqmLuE) |

### Run with Docker

For a local trial on Linux, macOS or WSL2, install Docker with Compose, curl and OpenSSL. Run the [installer](./install.sh) from a writable directory.

```bash
curl -fsSLO https://raw.githubusercontent.com/VitalyTolstik/janosik/main/install.sh && bash install.sh
```

Open <http://localhost:3210/app/> and choose **Create account**. The first account works without SMTP. Follow the [setup guide](./docs/SELF-HOSTING.md#3-first-run-account-registration-master-panel) to add more users.

## Five levels of control

A page header gets cut off on mobile. In each of five runs, the agent picks up `JAN-001` from **To do**. At level three, it tries to move the card with only two of three checks complete.

[![Watch How Janosik Checks AI Work on YouTube. Five levels of control, demonstrated in Janosik Lite.](./docs/assets/five-levels-of-control.jpg)](https://youtu.be/pj4IHhQd3VQ)

| [Watch the demo](https://youtu.be/pj4IHhQd3VQ) | What changes at each level |
| --- | --- |
| [00:20&nbsp;·&nbsp;Human&nbsp;review](https://youtu.be/pj4IHhQd3VQ?t=20) | The agent picks up the card over MCP. You inspect the pull request and try the fix on mobile. |
| [00:45&nbsp;·&nbsp;Skill](https://youtu.be/pj4IHhQd3VQ?t=45) | The Janosik skill guides the agent through a checklist. The agent records test results and links the pull request. |
| [01:08&nbsp;·&nbsp;Workflow](https://youtu.be/pj4IHhQd3VQ?t=68) | The board blocks the move to Review while a checklist item is still open. |
| [01:36&nbsp;·&nbsp;Two&nbsp;agents](https://youtu.be/pj4IHhQd3VQ?t=96) | A Worker hands off the fix. A Reviewer with a separate key checks it and can move the card to Done. |
| [02:03&nbsp;·&nbsp;Approval](https://youtu.be/pj4IHhQd3VQ?t=123) | You approve one specific move. The card stays in Review until the agent applies that plan. |

You judge what the tests prove. Janosik enforces the board rules. GitHub handles the merge.

## What happens when something goes wrong?

- **Two agents pick the same task.** The second claim fails until the first is released or expires. [PR&nbsp;#121](https://github.com/VitalyTolstik/janosik/pull/121)
- **An agent changes an approved command.** Janosik checks the plan again before applying it. The changed plan needs a fresh approval. [PR&nbsp;#290](https://github.com/VitalyTolstik/janosik/pull/290)
- **A teammate edits the card before rollback.** If the rollback would overwrite that edit, Janosik stops the rollback and keeps the teammate’s work. [PR&nbsp;#284](https://github.com/VitalyTolstik/janosik/pull/284)

## Janosik Lite

Install [Janosik Lite 1.1.62](https://github.com/VitalyTolstik/janosik/releases/tag/desktop-v1.1.62), open **Janosik** and create your first board. Lite runs its own backend. You can start without Docker, registration or an AI agent.

- **Windows x64** · [EXE](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_x64-setup.exe) · [MSI](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_x64_en-US.msi)
- **macOS Apple Silicon** · [DMG](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_aarch64.dmg)
- **Linux x64** · [DEB](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_amd64.deb) · [AppImage](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_amd64.AppImage)

The [Lite guide](./docs/lite.md) covers signing, updates and local backups. Offline AI requires a local model and an MCP client.

[![Watch the complete Janosik Lite tutorial. 44 chapters, English captions, 1 hour and 4 minutes.](./docs/assets/lite-tutorial.webp)](https://youtu.be/o_hlcKqmLuE)

[00:16&nbsp;First&nbsp;board](https://youtu.be/o_hlcKqmLuE?t=16) · [10:57&nbsp;Epics](https://youtu.be/o_hlcKqmLuE?t=657) · [35:26&nbsp;Workflow&nbsp;matrix](https://youtu.be/o_hlcKqmLuE?t=2126) · [40:46&nbsp;MCP&nbsp;setup](https://youtu.be/o_hlcKqmLuE?t=2446) · [48:02&nbsp;Approvals](https://youtu.be/o_hlcKqmLuE?t=2882)

<details>
<summary>Compare Janosik and Janosik Lite</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/editions-night.webp">
  <img src="./docs/assets/editions-day.webp" alt="How do you work? Janosik for a team on your server or Janosik Lite for one person on a computer." width="100%">
</picture>

| Edition | Janosik | Janosik Lite |
| --- | --- | --- |
| Storage | PostgreSQL and server files | SQLite and local files |
| Agents | [MCP over stdio or HTTP](./mcp/README.md) | [Local MCP over HTTP](./docs/lite.md#connect-an-agent) |
| Access | Browser connected to your server | Desktop app, including offline use |

</details>

## Working with AI agents

Start with an **Observer** key for one test board. Give each agent its own key and expiry date.

### Connect to Lite

1. Open **Agents → API keys → Connect AI**. Choose Codex, Claude Code or Cursor and select **Copy template**.
2. Paste the entry into the file Lite shows. Create a key and set the template’s environment variable to the key alone.
3. Keep Lite open, restart the client and check for `janosik_list_boards`. [Connection guide](./docs/lite.md#connect-an-agent)

### Connect to self-hosted Janosik

For the local Docker trial, your client runs `npx -y @janosik/mcp@1.1.61` (Node.js 24). Set `JANOSIK_TOKEN` in its environment using a key from **Account → API keys**. Add the `janosik` entry below and restart the client.

<details>
<summary><strong>Claude Code</strong> · <code>.mcp.json</code></summary>

```json
{
  "mcpServers": {
    "janosik": {
      "command": "npx",
      "args": ["-y", "@janosik/mcp@1.1.61"],
      "env": {
        "JANOSIK_URL": "http://localhost:3210",
        "JANOSIK_APP_BASE": "/app",
        "JANOSIK_TOKEN": "${JANOSIK_TOKEN}"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Cursor</strong> · <code>~/.cursor/mcp.json</code></summary>

```json
{
  "mcpServers": {
    "janosik": {
      "command": "npx",
      "args": ["-y", "@janosik/mcp@1.1.61"],
      "env": {
        "JANOSIK_URL": "http://localhost:3210",
        "JANOSIK_APP_BASE": "/app",
        "JANOSIK_TOKEN": "${env:JANOSIK_TOKEN}"
      }
    }
  }
}
```

</details>

[Client examples](./mcp/README.md#connect-a-client) · [HTTP gateway](./mcp/README.md#shared-streamable-http-gateway) · [MCP tools](./mcp/README.md#tools)

### Try a read-only task

> Read the first available card on my board. Summarize the acceptance criteria and tell me what evidence would show that the fix works. Leave the board unchanged.

For a hands-on task, install the full [Janosik skill](./skills/janosik/README.md) folder, including its references. The skill guides the agent through claiming a card, checking the work and handing it back for review.

## Which actions need your approval?

Try this setup on a test board. In [Workflow](./docs/guide/en/user-guide/workflow.md), mark **Done** as a completion column. In **Board settings → Agents & automation**, leave **Trusted CI** off.

| Action | Setting | Result |
| --- | --- | --- |
| Move to Done | Require approval | A Reviewer can request the move. A Worker cannot close the card. |
| Delete a card | Block completely | The API refuses deletion, even for a Trusted CI key. |
| Change the workflow | Require approval | An agent with an Admin key has to ask before changing the rules. |

A board admin reviews the exact request in **Agents**. After the agent applies it, open **Runs** to inspect the result or preview a rollback. To stop new writes, pause one session, one key or all agents on the board.

[Try the approval walkthrough](./docs/guide/en/user-guide/agent-practice.md) · [Watch a blocked deletion](https://youtu.be/GfoJ2cgMJcs) · [Pause two agents](https://youtu.be/FBy8Bwqa-hs)

## One board, four views

Group related work into epics, link dependencies and set limits on work in progress. Switch views to plan deadlines, compare priorities or follow recent changes.

<a href="./docs/guide/screens/board/en-board.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/guide/screens/board/en-dark-board.webp">
  <img src="./docs/guide/screens/board/en-board.webp" alt="Janosik release workspace with a registration epic, assigned cards and a review column." width="100%">
</picture>
</a>

[Board](./docs/guide/screens/board/en-board.webp) · [Calendar](./docs/guide/screens/board/en-calendar.webp) · [Table](./docs/guide/screens/board/en-table.webp) · [Watch](./docs/guide/screens/board/en-watch.webp)

Open a card to keep the original bug report, screenshots, checklist and review comments together. Share a permanent link with a teammate or pass the same card to an agent.

<details>
<summary>Try a checklist rule on one card</summary>

In **Board settings → Workflow → Matrix**, choose the move from **In progress** to **Review**. Require all checklist items to be complete and enable transition control.

Add three checks to a card and finish two. Use **Check a card** to see why it cannot move. A card with no checklist passes this condition, so add the checks before starting work. [Workflow guide](./docs/guide/en/user-guide/workflow.md)

</details>

## Built with Janosik

I use Janosik to build Janosik. In [PR&nbsp;#457](https://github.com/VitalyTolstik/janosik/pull/457), I brought together 24 tasks to improve the MCP server and the skill. The agents worked from the board. I reviewed the results and decided what shipped.

Two changes came straight from that workflow. The [skill](./skills/janosik/SKILL.md) now explains how to resume work after a lost connection and how to hand a finished task back for review.

## About the author

I’m [Vitali Toustsik](https://github.com/VitalyTolstik), a QA automation engineer and the creator of Janosik. I built it because I kept asking the same question after an agent finished a task. Which checks did it actually run? I wanted that answer on the card, where the next reviewer could find it.

## Self-hosting with Docker (production)

For a public deployment, follow the [self-hosting guide](./docs/SELF-HOSTING.md). Use the Compose file, environment template and image from the same [server release](https://github.com/VitalyTolstik/janosik/releases/latest). Set up HTTPS, the public origin and the trusted proxy settings before opening access.

<details>
<summary>Create the first platform owner and a board account</summary>

The first platform administrator becomes the owner. From the installation directory, run the command below with your email address and enter a password at the hidden prompt.

```bash
docker compose exec app node /app/backend/scripts/admin-cli.cjs create --email me@example.com
```

Sign in at `/app/admin`. If SMTP and bootstrap are off, choose **Users → Create user**. Verify an email address you control, then sign in to `/app/` with the board account.

</details>

After the local trial, set `ALLOW_BOOTSTRAP_USER=false` and `ALLOW_REGISTRATION=false` for a private instance. Run `docker compose up -d` in the install directory to apply the change.

[Setup by OS](./docs/INSTALL-BY-OS.md) · [Configuration](./docs/SELF-HOSTING.md#4-environment-reference) · [Email](./docs/SELF-HOSTING.md#5-email-optional) · [Backups and upgrades](./docs/runbooks.md)

## Architecture

The browser and MCP clients send board edits through the same command API. It checks access and workflow rules, commits changes to PostgreSQL and streams updates to connected browsers.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/arch-dark.svg">
  <img src="./.github/readme/arch-light.svg" alt="Server architecture. The React app and MCP server share the Janosik API. PostgreSQL stores board data, Redis handles queues and SQLite stores the local journal." width="100%">
</picture>

[Shared model](./shared/src/store) · [Command API](./backend/src/commands) · [OpenAPI](./contracts/openapi.yaml) · [Compose stack](./docker-compose.yml)

<details>
<summary>Local load test and its limits</summary>

With 100 simulated agents on one board, the 95th percentile for a move request was **142 ms**. Each agent ran one cycle every 20 seconds. With 500 agents writing continuously across 20 boards, it rose to **5.09 s**.

The HTTP client and services shared a machine with 16 logical CPUs and raised rate limits. These numbers measure the HTTP API. [Method and results](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/docs/agent-capacity.md) · [Raw data](https://github.com/VitalyTolstik/janosik/blob/78c1af15c2e310ed02ba65fdeb85342f37a72631/docs/agent-capacity-results.json)

</details>

## Documentation

Read the guides in [English](./docs/guide/en/README.md) or [Russian](./docs/guide/ru/README.md).

| I want to… | Start here |
| --- | --- |
| Plan work | [Getting started](./docs/guide/en/getting-started.md) · [Cards](./docs/guide/en/user-guide/cards.md) · [Epics](./docs/guide/en/user-guide/epics.md) · [Views](./docs/guide/en/user-guide/views.md) |
| Use Lite | [Lite guide](./docs/lite.md) · [Updates](./docs/lite.md#update-lite) · [Move a board](./docs/lite.md#move-a-board) |
| Work with an agent | [First task](./docs/agent-launch.md) · [Janosik skill](./skills/janosik/README.md) · [MCP server](./mcp/README.md) |
| Run a server | [Administration](./docs/guide/en/admin/index.md) · [Self-hosting](./docs/SELF-HOSTING.md) · [Runbooks](./docs/runbooks.md) |
| Explore the project | [User guide](./docs/guide/en/user-guide/index.md) · [Changelog](./CHANGELOG.md) · [Roadmap](./docs/ROADMAP.md) |

<a href="https://www.youtube.com/channel/UCiv93ni1RPCllFjELGbsbyw">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/youtube-dark.webp">
  <img src="./docs/assets/youtube-light.webp" alt="Visit Janosik on YouTube for setup guides and AI agent demos." width="100%">
</picture>
</a>

## Community and support

- [Open an issue](https://github.com/VitalyTolstik/janosik/issues/new/choose) for questions, bugs and feature requests.
- For security concerns, follow the [private reporting instructions](./SECURITY.md).
- For collaboration, email [janosik.support@gmail.com](mailto:janosik.support@gmail.com).

## Contributing

Read the [contributor guide](./CONTRIBUTING.md) for local setup, tests and commit sign-off. Start from `main`, work on a branch and open a pull request. The [engineering rules](./docs/engineering.md) explain how the UI, API and shared model fit together.

[Build Lite from source](./docs/lite.md#run-from-source) · [Browser tests](./e2e/README.md) · [Contributors](https://github.com/VitalyTolstik/janosik/graphs/contributors)

## License

[AGPL-3.0-or-later](./LICENSE) · © 2026 Vitali Toustsik · [Trademark policy](./TRADEMARK.md)

You can self-host, modify and distribute Janosik under the license. If you run a modified version as a network service, offer the corresponding source to its users.

<details>
<summary>FFmpeg in the Docker image</summary>

The server image includes [Debian’s FFmpeg package](https://packages.debian.org/bookworm/ffmpeg). Find its license under `/usr/share/doc/ffmpeg/`. To identify the source version, replace `IMAGE` with your image reference.

```bash
docker run --rm --entrypoint dpkg-query IMAGE -W -f='${source:Version}' ffmpeg
```

Find the matching source in the [Debian archive](https://snapshot.debian.org/package/ffmpeg/).

</details>
