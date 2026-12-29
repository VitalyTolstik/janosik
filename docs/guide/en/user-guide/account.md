# Account, keys and preferences

Sign in with your Janosik account to open your boards.

## Sign in and register

The sign-in screen has one form with two modes. `Sign in` asks for your
`Email` and `Password`; `Create account` also offers an optional `Name` field.
Your account lets you access the same boards across devices. The link
at the bottom switches between the two modes.

![The sign-in screen.](../../screens/guide/login-en.png)

When external sign-in is enabled, the sign-in screen shows **Continue with
Google**, **Continue with Яндекс**, or both.

- If you've already linked the provider, use its button to sign in.
- If you already have a password and a confirmed email address, sign in with
  your password first and [link the provider in Account → Security](#security).
  A matching email address alone does not link the provider.
- If you're new to Janosik and registration is open, continuing with a
  provider creates an account without a Janosik password.

After a successful external sign-in from a board, card or agent link, the app
returns to that link. If sign-in fails, the app keeps the link so you can
retry. Signing out after registration returns you to the sign-in form.

After five wrong passwords for one address, sign-in pauses for that address:
first for 30 seconds, then twice as long after each further miss, up to 15
minutes. The message says how long to wait.

If an existing account's email was never confirmed, signing in with a provider
using that email removes the account's password, signs out every device and
revokes its API keys before linking the provider. You then sign in through
that provider.

Sign-in explains when an account is disabled or the service is temporarily
unavailable. Registration explains when sign-up is closed or unavailable.
On a short screen, scroll down to reach the controls. Changing the interface
language clears the language handoff in the URL and saves the new preference.

## Forgot your password?

On the sign-in screen, choose **Forgot password?** and enter your email. If an eligible account exists, you will receive a single-use recovery code. Enter the code and your new password within 15 minutes. Check your spam folder if the email does not arrive. This works for accounts with a verified email and a local password. After a reset, all refresh sessions and API keys are revoked. If email recovery is unavailable, contact your administrator; OAuth-only accounts should sign in through their provider.

## Confirm your email

When email delivery is configured, the app asks you to `Confirm your email` after registration. It sends a
six-digit code to your address; type it in and press `Confirm`. If the code
does not arrive, use `Resend code`. If you mistyped the address, use `Use a
different email` instead of leaving it reserved; you can also `Sign out` from
this screen. A registration that is never confirmed is removed after the
install's unverified-account window, releasing the address.

## The account panel

Open your avatar in the header. The panel groups **Profile**, **Security**,
**API keys**, **Preferences** and **Data**. Confirm **Sign out** to end
the current session.

### Profile

![The Profile section shows your avatar, display name, email preferences and sign-in address.](../../screens/guide/account-profile-en.png)

- `Profile photo` — upload a PNG, JPEG, GIF or WebP image. The uploaded photo
  replaces the initials.
- `Avatar color` — pick a color for your initials, or leave it on automatic.
- `Display name` — shows on cards, in the feed and in the list of online members.
- `Scheduled digests and due reminders` — uncheck to stop summary e-mails;
  board activity is unaffected.
- `Attention emails` — operational letters for approvals, assignments, quota
  and agent events. The in-app inbox stays available when it is off.
- `Email me about mentions` — mention letters only; mention rows still appear in
  the bell and `/inbox`. Invitation letters are transactional and ignore these
  switches.
- `Email` — your sign-in address, shown read-only. Use `Change` to start the
  change flow.

### Security

**To change your email**, enter the new address and, if the account has one, your current password. The
app sends a six-digit code to the new address. Type
the code to confirm. Other devices are signed out after the change.

**Change your password** asks for your current password when one is set, and a new one, entered
twice. After a change, other devices are signed out and every API key is
revoked, so create new keys for your scripts and agents.

**To link a provider**, sign in with your password and open **Account →
Security**. Enter your **Current password**, then select **Link Google** or
**Link Яндекс**. Choose the address that matches your Janosik account and
confirm access with the provider. Janosik signs you back into the same
account. If you linked the provider after an unsuccessful sign-in from a
board, card or agent link, reopen that link to continue.

### API keys

![The API keys section shows a read-only Observer key limited to one board.](../../screens/guide/account-api-keys-en.png)

API keys are personal tokens for scripts and integrations. A token acts as
you, so keep it secret.

Use `Create key`, give it a `Name`, and choose when it expires: `Never`,
`In 30 days`, `In 90 days` or `In a year`. You can also scope the key: pin it
to one board, choose a `Scope preset` (`Observer`, `Worker`, `Reviewer` or
`Admin`), make it read-only (every write is refused), give it its own
requests-per-minute budget, and optionally mark it `Trusted CI`. A new key
starts as `Worker`; the preset never raises your board role. `Observer` only
reads, `Reviewer` may also move cards into a done column, and `Admin` may
administer the board (members, shares, delete). Even `Admin` cannot delete
cards, columns or labels without a human approval; `Trusted CI` is the explicit
exception for a trusted pipeline, and a board policy can block destructive
actions entirely. A destructive agent call without approval is refused with
`409 approval_required`; the request names the exact plan, and a human board
ADMIN approves or rejects it in the browser before the agent repeats the call
with `X-Approval-Id`. Nothing is applied before that decision. If an agent only needs to
read data, use an `Observer` key restricted to one board. The key itself is
shown once, with a `jnk_` prefix; copy it then and store it in a password
manager. To connect an agent, use the key in the [MCP configuration](../mcp.md).
The list shows each key's name, status (`Active`, `Expired` or
`Revoked`), its effective scope, when it was created, when it was last used and
when it expires. **Revoke** permanently disables the key. An open event stream
closes on its next successful [access check](../security.md#realtime-streams).
**Delete** removes the revoked key from the list. Sessions, activity and audit
records remain available.

Manage keys in a signed-in browser. An API key cannot manage other keys,
change your password, email or profile, or accept personal invitations. A
board administrator can manage invitations to a board subject to the key's
scope and board policy. Use `Edit` on an existing key to change its name,
board scope, scope preset, trusted-CI flag, read-only flag or rate limit; the
server validates and audits the change. Set the expiry when creating the key.
To change the expiry or get a new secret, create a replacement key and revoke
the key it replaces. The row shows the effective permissions, board scope,
rate limit and pause state.

**Read own diagnostic logs** is optional. When an agent needs to investigate
a failed call, this permits lookup by exact support code within the same
MCP connection. It grants no access to the full instance journal. See
[diagnosing an agent call](agent-practice.md).

### Pausing and stopping agents

Every API key row has two reversible controls and one permanent one. `Pause`
stops new writes with that key; an in-flight request still finishes, and the
next write is refused with `403 agent_paused` instead of being queued. Reads,
heartbeat and end-session keep working. `Resume` releases only that key's own
pause. `Stop all` at the top of the section pauses every live key at once;
`Resume all` clears only that bulk stop, so a key paused on its own stays
paused until you resume it individually. `Revoke` is the kill switch: the key
stops working at once, its sessions are cancelled, claims it holds are
released. Only a signed-in user can pause or resume a key in the browser.

### Preferences

![The Preferences section lets you choose the language, time format, theme and board background.](../../screens/guide/account-preferences-en.png)

Preferences are personal. The language is stored on your account, so it follows
you across devices; the remaining display options apply to this browser:

- `Language` — English or Русский; also used for announcement banners and email.
- `Time format` — `Auto` (follows the language), `12-hour (AM/PM)` or
  `24-hour`.
- `Theme` — `Light` or `Dark`.
- `Board background` — `Solid`, `Paper`, `Dots`, `Grid` or `Concentric`.

Changing the language is saved to your account best-effort while online; a
`?lng=` handoff from the documentation or marketing site applies for that visit.

Column transparency and blur are set on the board itself, from the column
appearance menu in the board view.

## Offline use and installing the app

Janosik is installable as a web app. It ships a manifest that requests a
standalone window and a service worker that caches the app shell and its
hashed files, so the app opens while you are offline. Use your browser's own
install option to add it; the app has no separate install button.

The cached app shell can open offline, but loading boards and saving changes
require a connection. An open tab keeps the data it has loaded.
Offline edits are not saved, and reloading loses unsaved changes. If a reload
cannot reach the server, the app says so and offers **Retry** instead of
pretending you were signed out; the session is restored when the connection
returns.

## Data and backups

Open **Board menu → Data & backups** to transfer boards or restore deleted items.

- `Export this board` downloads the open board as `janosik-board.json`. It is
  disabled when no board is open and is separate from the all-boards file. A
  board above 25 MB is refused with advice to use `pg_dump`, because an export
  must import back.
- `Export JSON` downloads all your boards as `janosik-boards.json`. A file
  above 25 MB is refused with advice to use `pg_dump` (the same limit applies
  to a single server board export), so an export can always be imported back.
- `Import JSON` reads a Janosik export and adds the imported boards to your
  account. A file from `Export this board` imports as one new board.
  An operator can set `MAX_BOARDS_PER_USER` to cap the number of boards.
  If an import would exceed the limit, no boards are added.
- **Board menu → Card archive** opens the active board's archived cards. Search and select
  cards across pages to restore them to a column or delete them. Select all
  applies to all search results; the restore destination must allow every
  selected card and have enough capacity. Deletion asks for confirmation.
  Selected cards disappear from the archive immediately while the operation
  runs in the background. Keep Janosik open until it finishes; if it stops,
  cards that were not processed appear again.
- `Recently deleted` lists cards, columns, comments and files removed from the
  open board during the retention window (30 days by default; the operator can
  change it). Any board ADMIN or MEMBER can restore an item; a card deleted with
  its column comes back when the column is restored. The maintenance sweep
  permanently deletes entries after the retention period. Inline images that a deleted comment unlinked
  stay deleted, so a restored comment can show a missing image.

![The card archive: archived cards of the active board, with restore and delete.](../../screens/guide/archive-en.png)

JSON export copies boards without attachment files. A complete instance backup
includes PostgreSQL, uploads, the diagnostic journal and configuration.
The operator schedules and verifies [backup and recovery](../runbooks.md).

### Your data and account

The account panel has a **Data & privacy** section:

- `Prepare a copy` queues a personal JSON bundle (profile, comments, activity,
  attachment metadata and full envelopes of boards where you are an ADMIN or
  MEMBER; boards you can only view are not copied). `Download` appears when
  the bundle is ready and stays valid for seven days. One export can be pending
  at a time; the bundle is capped at 50 MB. This file is for your records and
  cannot restore your account. To transfer boards, use `Export JSON` and
  `Import JSON` in the data menu described above. Attachment files are not included.
- `Delete account` disables the account immediately, revokes sessions and API
  keys and schedules permanent erasure after seven days. Enter the email
  address on your account and your current password. If you only sign in
  through OAuth, request an email code and enter it instead of a password.
  The app confirms the session automatically. Each new request restarts
  the seven-day window. Once it passes,
  the account and its source personal records cannot be recovered. Public board
  snapshots published before deletion can still contain your display name,
  comments and attachment copies. A board admin can revoke or refresh the
  snapshot while the source board is accessible. A platform admin can also
  revoke a snapshot whose source board was purged.

#### What remains in diagnostics after deletion?

PostgreSQL keeps a minimal record of each request. The index has no automatic
age-based deletion. It stores the time, request ID, operation, outcome and
references to affected objects.
A stable code replaces your account ID. Instance administrators can use it
to connect related actions even after the account is gone. A board role alone
does not grant access to this history. The index contains no copies of your
email address, passwords, card titles, comments or request bodies.

The detailed technical logs live in rotating SQLite files. When the storage
limit is reached, rotation removes files in order of creation. Deleting your account does not
immediately clear these logs. Rotating the files leaves the PostgreSQL
history in place. For example, an administrator may still see when a card
moved and whether the move succeeded after the technical details have expired.
