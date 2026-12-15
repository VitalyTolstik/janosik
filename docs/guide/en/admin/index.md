# Admin panel

Use `/app/admin` on a self-hosted instance to manage accounts, monitor the service and investigate requests. The master panel has its own sign-in and session. A board admin needs a separate master account to enter.

[![Overview showing the API version, uptime, database response time, counts and 14-day charts.](../../screens/guide/admin-en.png)](../../screens/guide/admin-en.png)

Start in **Overview**. Check the server version and database response time, then compare registrations and commands over 14 days. Select the image to enlarge it.

For one failed operation open **Settings → Observability → Logs**. See [how to look up a request](monitoring.md#find-a-request).

## Who can use the panel

The panel is for master accounts, not for regular users. Master accounts are
stored in the `AdminUser` table, separately from regular users in `User`. They
sign in through
`/api/v1/admin/auth/*`, which uses a separate JWT audience (`janosik-admin`) and refresh cookie.

Masters come in two tiers:

| Role | Panel access |
| --- | --- |
| `OWNER` | Full data access plus the masters area and every owner-only control. |
| `OPERATOR` | Full data access, but cannot manage masters or change owner-only settings, including a user's email address or verification state. |

Managing masters, email, OAuth login, limits and retention requires an owner. The server checks permissions on every change. If an action is unavailable, check your master role.

## Three ways to create a master

There is no public HTTP endpoint that creates a master. A master account comes
from one of three paths.

### 1. Create the first master

In the installation directory, run the following against the running Compose stack. Replace the sample address and enter the password when prompted.

```sh
docker compose exec app node /app/backend/scripts/admin-cli.cjs create --email me@example.com
docker compose exec app node /app/backend/scripts/admin-cli.cjs list
```

For a source checkout with backend dependencies installed and `backend/.env` configured, use the workspace commands instead. Run `passwd` only to reset a password.

```sh
npm run admin:create -w backend -- --email me@example.com
npm run admin:passwd -w backend -- --email me@example.com
npm run admin:list   -w backend
```

- `create` normalizes the email to lowercase and rejects an invalid address.
  The first master in an empty database becomes `OWNER` automatically. Every
  later one is `OPERATOR` unless `--owner` is passed. `--display-name` is
  optional.
- The password is never taken from the command line. It is prompted with a
  hidden input and confirmed, or read from the `ADMIN_PASSWORD` environment
  variable for automation. It must be 8 to 100 characters.
- `passwd` resets an existing master’s password, revokes all of its refresh sessions and
  clears any lockout.
- `list` prints every master (email, role, display name, last login, disabled
  or locked flags). No secrets are shown.
- The CLI writes an audit row, so account creation or a password reset appears in the panel's
  audit trail.

### 2. The panel (owner only)

An owner opens **Access & security → Masters** and clicks **Add master**. The dialog takes an email, an
optional display name (at most 50 characters) and a `Grant owner rights`
checkbox that selects `OWNER` or `OPERATOR`. The server generates a one-time
password and shows it once.

### 3. Promote an existing user (owner only)

An owner opens a user's detail page and runs `Promote to master`. This creates
an `OPERATOR` master with the same email and a new temporary password. The
dialog requires typing the account's email to confirm. If a master already
exists with that email, the request answers `409`.

## How to sign in

Open `/app/admin` and enter your master email address and password. If two-factor authentication is enabled, enter the six-digit code from your authenticator. The **Overview** page opens after sign-in.

If the account is temporarily locked, wait for the lock to expire. If access is denied, check that the account is active and your IP address is allowed. The IP allowlist also applies during a session. Use the server-side `passwd` command to reset the password. It signs that master out of all sessions.

## The shell

The sidebar groups the console into eight sections. See [Console navigation and shortcuts](redesign.md) for the full map.

### Sidebar sections

| Group | Sections |
| --- | --- |
| Operate | Overview, Users, Boards, Moderation |
| Govern | Audit & activity, Communications |
| Configure | Access & security, Settings |

The top bar shows breadcrumbs, the signed-in identity (with a `Master` badge
for owners), the command-palette trigger, the density and theme toggles, the
shortcut sheet and `Sign out`. The sidebar footer holds the language switcher
and `Back to boards`.

### Responsive layout

The sidebar is 232 px on desktop, a 64 px icon rail between 640 and 959 px, and
a 280 px sheet behind a scrim at 639 px and below. At 639 px and below tables
become labelled cards, so the content keeps the full phone width.

### Keyboard and preferences

- `Ctrl` or `Cmd` + `K` opens the command palette from anywhere in the panel.
- `Ctrl` or `Cmd` + `B` toggles the sidebar. The collapsed state is a narrow
  icon rail, and the choice is remembered in `localStorage` under
  `janosik.admin.sidebar`.
- `g` followed by `d/u/b/m/a/c/s/,` opens a section. `?` opens the shortcut
  sheet.
- The density toggle switches 36 px and 30 px table rows and is remembered
  under `janosik.admin.density`.
- The theme toggle switches between light and dark.
- The language switcher switches the panel between English and Russian.

### The command palette

The palette combines navigation, actions, recent pages and cross-entity
search. It searches users, boards, cards, comments, attachments and labels
against `GET /api/v1/admin/search?q=`; results are grouped and keyboard-navigable
with `↑`/`↓` and Enter. If the request fails it offers a retry instead of an
empty result.

## Agent control is not part of the admin panel

Use the master panel to trace an API request or examine the audit trail. To act on a run, sign in with a regular board account and open **Agents → Runs**. Only an admin of that board can approve changes, pause sessions on the board or roll back an eligible run. A master role does not grant board access.

The key owner can stop a key in **Account → API keys**. Revoking a token in the master panel is an account action. It leaves previous changes in place. See [Agents and rollback](../user-guide/agents.md) and [API keys](../user-guide/account.md).

## Pages in this section

- [Console navigation and shortcuts](redesign.md) maps the eight sections and explains search, filters and mobile navigation.
- [Monitoring and logs](monitoring.md) covers request diagnostics, the dashboard, activity, commands and audit events.
- [Users and masters](people.md) covers the user list and its actions, the user
  detail page and the Masters tab.
- [Boards, cards and content](content.md) covers boards, the board content
  editor, cards, and the columns, labels, checklists, comments, attachments,
  sessions, tokens and public shares browsers.
- [Email, security and operations](settings.md) covers the email service, OAuth
  login, security, traffic, the demo swarm, operations, communications,
  observability, and the user-facing announcements banner.

For the user-facing side of the product, see the
[user guide](../user-guide/index.md). The [API reference](../api/index.md) describes user-facing
endpoints. The administrative API uses separate authentication.
