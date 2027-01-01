# Janosik Lite

Use Lite for personal boards on one computer. The desktop app includes its own backend and SQLite database. You can start without Docker, a server account or an AI agent.

Download [Janosik Lite 1.1.62](https://github.com/VitalyTolstik/janosik/releases/tag/desktop-v1.1.62) for your computer. The installed app is named **Janosik**. The window title is **Janosik Lite**.

- Windows x64 — [EXE](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_x64-setup.exe) · [MSI](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_x64_en-US.msi)
- macOS Apple Silicon — [DMG](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_aarch64.dmg)
- Linux x64 — [DEB](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_amd64.deb) · [AppImage](https://github.com/VitalyTolstik/janosik/releases/download/desktop-v1.1.62/Janosik_1.1.62_amd64.AppImage)

Windows packages are unsigned. The Mac app has an ad hoc signature and is not notarized. Compare the SHA-256 checksum with the file for your platform on the release page.

[![Watch the complete Janosik Lite tutorial on YouTube. 44 chapters in 1 hour and 4 minutes, with English captions.](./assets/lite-tutorial.webp)](https://youtu.be/o_hlcKqmLuE)

Follow a header bug from [your first board](https://youtu.be/o_hlcKqmLuE?t=16) to [reviewing the agent’s plan](https://youtu.be/o_hlcKqmLuE?t=2882). The [full tutorial](https://youtu.be/o_hlcKqmLuE) has 44 chapters and English captions.

## Update Lite

1. For each board, choose **Board files → Download a local copy**. Pick a location outside the app profile and make sure the `.janosik` file is there.
2. Select **Save and quit** in the profile settings. Closing the window can leave Lite running in the tray.
3. Install the [new version](https://github.com/VitalyTolstik/janosik/releases/tag/desktop-v1.1.62) for your platform. Reopen Lite and check the board switcher.

If Lite reports an incomplete profile, keep a copy of the original folder
before restoring a complete backup. A `.janosik` file restores one board.

## Run from source

Install Node.js 24 with npm, Git, Rust via rustup and the [Tauri 2 prerequisites for your system](https://v2.tauri.app/start/prerequisites/). The first build needs internet access to fetch dependencies.

```sh
git clone https://github.com/VitalyTolstik/janosik.git
cd janosik
rustup toolchain install 1.96.0 --profile minimal
npm ci --include-workspace-root -w ui -w brand -w shared -w mcp
npm run desktop:dev
```

Keep the terminal open and use the desktop window. The development build uses a separate profile. To move a board to an installed build, [export a local copy](#move-a-board).

## Create your first board

Open the arrow next to the board name and choose **Start with an example** or **Create empty board**. Create a board and add a card. You can read and edit it offline. Lite keeps the board in SQLite and attachments in your profile folder.

## Personal assignments and AI

Choose **Take for myself** on a card to keep it out of the agent's ready queue.
Choose **Unassign myself** to make it eligible again if it meets the other
conditions. Use **Mine** and **Unassigned** to filter the board. An agent's
temporary reservation is separate from your assignment.

Use the copy button next to a card or epic key to paste it into a chat.
For a link inside Lite, open the menu and choose **Copy internal link**.
To review a proposed change, open **Inbox → Approvals → Open approvals**.

If a transition says **Unavailable in Lite**, open it in **Workflow**. Choose
**Allow in Lite** to use it with your profile or **Disable transition** to
keep it closed. If you disable the last active transition, enable another one
before saving. Turning off enforcement would allow all moves.

## Connect an agent

Lite provides a local Streamable HTTP MCP endpoint while the app is running. To work offline with AI, install a local model and a client that supports Streamable HTTP and bearer authentication. A cloud model still needs internet access and may receive board content from your client.

1. Open **Agents → API keys → Connect AI**. Choose Codex, Claude Code or Cursor and a client profile. Select **Copy template** and add the entry to the configuration file shown in Lite. Keep any existing server entries.
2. Under **API keys**, select **Create key**. Give each client profile its own key. Start with **Observer** on one board to test read access.
3. In the client’s private environment settings, set the variable named in the template to the key alone, without the `Bearer` prefix. For the primary Codex profile, use `JANOSIK_DESKTOP_CODEX_TOKEN`. Keep the key out of your repository and chat.
4. Restart the client with Lite open. Check that `janosik_list_boards` appears in the tool list and ask the agent to list your boards.

Start Lite before the client and disable automatic reconnection while Lite is closed. Another process could listen on the same port. Use the exact address shown in Lite, for example `http://127.0.0.1:3847/mcp`. If Lite reports a changed address, it has revoked the previous keys. Update each client’s template and create a fresh key for it.

## Move a board

Open **Board files** in Lite. Transfer one board at a time.

- **Between Lite profiles or computers**, select **Download a local copy**. The `.janosik` file includes attachments and current comments. Lite accepts local copies up to 512 MiB.
- **Between Lite and a server**, use **Download JSON** in Lite or **Export this board** under [Board menu → Data & backups](./guide/en/user-guide/account.md#data-and-backups) on the server. JSON carries the board without attachment files or comments. Lite accepts a single board up to 12 MiB.

In Lite, select the file and choose **Import as a new board**. On a server, use **Import JSON**. Check the new board before removing the original. The copies stay independent. Neither format transfers history, API keys or pending approvals.
