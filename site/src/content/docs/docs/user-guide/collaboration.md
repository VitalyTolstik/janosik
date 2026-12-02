---
title: Collaboration, sharing and search
description: Board members and roles, realtime updates, public read-only links, search, filters and shortcuts.
---

Members, realtime updates and public share links all come from the server, so
they are present in the shipped app. (In the no-backend local mode there is one
person and one browser, and those controls are hidden.)

## Board members and roles

The members button in the header opens the member list. Everyone on a board
can open it; only an admin can change it.

![The members dialog: the roster with role pickers and an invite form.](/screens/members.png)

Each board has three roles:

- `Admin` — manages members and share links, and can archive or delete the
  board.
- `Member` — can edit the board freely.
- `Viewer` — can only view the board.

A board can never lose its last active admin: the last admin cannot be
demoted, removed or leave. Pending and expired admin rows do not count as a
replacement.

### Invite by email

An admin uses the `Invite by email` form: type an address, pick a `Role` and
submit with `Invite`. The invitation is pending until the invitee accepts it.
The confirmation reads `If <email> has a Janosik account, they'll see the
invitation` whatever the address: the app never reveals who has an account.
An address without an account receives nothing, so invite the person again
once they have signed up.
For a `Viewer`, the admin can also set an `Access until` date, after which the
access expires.

### Manage members

An admin can change a member's role at any time, set or clear a viewer's
expiry, and remove a member (behind a confirmation). A viewer's row shows
`no expiry`, `until <date>` or `access expired`. An expired viewer stays on
this list so an admin can remove the row or invite the person again; the
lapsed row never grants access. Pending invitations appear in the same dialog:
an admin can change the invited role or a viewer's `Access until` date before
the invitee answers, and an expired invitation is flagged.

### Leave a board

Your own row in the members dialog has `Leave board`, behind a confirmation.
On narrow screens, or without opening the dialog, the same action is available
from the board switcher: open it and use the leave icon on the board's row.
Leaving removes your membership, so the board disappears from the switcher and
a direct board URL is denied. Cards and comments you wrote stay on the board
and keep your name in history and comment attribution. An admin can leave only
while another active admin remains; otherwise the app explains that another
admin is needed and refreshes the roster.

## Invitations

The bell in the header opens your pending board invitations in the Inbox
panel. Each row shows the board, who invited you, the role and a viewer's
expiry. Use `Accept` to join the board — it then appears in your switcher — or
`Decline` to refuse. Invitations appear only once you have confirmed your
email address. If they fail to load, use **Retry loading invitations** in the
panel. Invitation mail is transactional: a verified account receives it even
when the notification switches below are off, and its link opens
`/inbox?tab=invitations`.

## Attention inbox

One click on the header bell opens the full personal Inbox in the shared right
panel, on desktop and phone alike. It shows tabs for All, Mentions,
Invitations, Approvals and System, with unread counts, the latest 50 rows,
per-row actions (`Mark read`, `Mark unread`, `Copy link`), an unread-only
filter and the read history under **Earlier**. The category strip stays
pinned while the list scrolls. The badge counts unread attention notifications
plus pending invitations.

**Mark all read** applies to the active tab, and invitations keep their own
accept/decline lifecycle. The panel heading takes focus when the bell opens
it; on a phone Escape closes the panel and returns focus to the bell.

The five tabs mean:

- **All** — unread mentions, approval updates and system events, newest first,
  with pending invitations pinned above them.
- **Mentions** — comment mentions addressed to you, with the card, board and a
  short `@You` excerpt.
- **Invitations** — board invitations, separate from the read/unread model.
- **Approvals** — approval and agent updates only. Approve or reject in
  **Agents → Attention**; the inbox never approves on your behalf.
- **System** — assignments, claim expiry, quota and security updates.

The tab list is a keyboard tab list: `←`/`→` move between tabs, `Home`/`End`
jump to the first or last one, and the selected tab carries
`aria-current="page"` plus `aria-selected="true"`. Opening `/inbox` moves focus
to the page heading; switching a tab keeps focus on that tab.

### Mentions

Type `@` in a comment, pick a teammate from the roster and send. Only an
explicit mention created through that picker notifies the person; typing
`@name` by hand, mentioning yourself, editing a description or simply
assigning a card does not create a mention row. A display name is sanitized
for the mention label (brackets/backticks are removed and double spaces
collapse), so the same person is recognized in the row excerpt and shown as
`@You`.

Each attention row with a destination is a real link to the place that needs
you: a blocked or handed-off card opens its card dialog, an approval opens the
Agents Attention queue for a board admin (the exact request when it is known),
while other recipients land on the board, a board limit opens that board, and a
revoked API key opens **Account → API keys**. An assignment notification opens
the card when one card was assigned, or the board filtered to your cards
(`f.assignee`) when a batch was assigned; assigning a card to yourself does not
notify you. An account-level limit opens the
account panel. Rows without a target stay plain text.

A plain left click marks the row read and then opens its destination. If the
read request fails, navigation still proceeds and the next refresh reconciles
the row. Cmd/Ctrl-click and middle-click intentionally leave the row unread
while opening it in a new browser tab, so you can read it there later.

### Email and digest settings

Open **Account → Profile** for the three independent switches:

- **Attention emails** — operational letters (approvals, assignments, quota,
  agents). The in-app inbox is always available.
- **Email me about mentions** — mention letters only. Turning it off keeps the
  mention rows in the bell and `/inbox`.
- **Send scheduled digests and due reminders** — summary letters; due reminders
  are sent only when an administrator sets the reminder lead above zero
  (`reminderLeadHours > 0`). Due dates do not create in-app attention rows.

Invitation mail does not follow these switches. To stop all immediate email,
turn off the matching switch; to read events without email, keep the in-app
inbox open.

## Realtime updates and presence

While a board is open, changes made by other members appear without a reload,
and the list of online members in the header shows who is on the board now.

<video controls muted loop playsinline poster="/media/feature-realtime.jpg">
  <source src="/media/feature-realtime.mp4" type="video/mp4" />
</video>

When someone else changes a card, it is briefly outlined in the author’s color.
Your own changes are not highlighted. If
the connection drops, the app reconnects and catches up from the last event it
saw. If it missed too much to catch up event by event, it reloads the board
instead. When your access to the board ends (you are removed, a viewer's
access expires), the live connection closes. The stream also re-checks the
credential that opened it: an expired access token, a password/email change,
sign-out, a revoked/expired API key or an API key narrowed to another board
closes it on the next keep-alive.

In server mode, edits are applied at once and sent to the server. If the
server refuses a change, the app rolls it back and shows a message. If the
network is down, the change is not saved and the app says so.

### Personal inbox stream

The bell and `/inbox` also subscribe to their own `GET /users/me/events` SSE
stream. A new mention, read-state change or invitation updates the counters and
rows without a reload. The personal stream is session-only (an API token cannot
open it) and has no replay cursor in the first release: after a reconnect the
client refetches the snapshot, and a 30-second poll plus a refetch on window
focus cover a missed frame. The keep-alive re-checks the session and closes the
stream on sign-out, a password/email change, a disabled account or a revoked
session.

## Public read-only share links

An admin can open the share dialog to create read-only links anyone can open
without an account.

![The share dialog: pick a mode, options and an expiry, then create the link.](/screens/share.png)

Choose a mode:

- `Live` follows the board as it changes.
- `Snapshot` saves the board and member list as they are when the link is
  created. Select comments and attachments to save their current versions
  with the snapshot. Captured content stays available after changes,
  archival or permanent deletion of the board, until the link is revoked
  or expires. A board admin can refresh the snapshot to publish current
  content. Comments are off by default for snapshots. Each snapshot can capture
  up to 500 attachments totaling 100 MiB and up to 1,000 comments totaling
  10 MiB of serialized comment data. A legacy board-only snapshot can display
  pre-capture comments and files while the source board and rows are available.
  Refresh it while the source is accessible to preserve independent copies.

Each link can show existing comments and attachments, and can be given an
expiry: `Never`, 1 hour, 24 hours, one week or about a month. Optionally give
the link a label for your own list.

Each board can have up to 5 active live links and 10 active snapshots. Expired
and revoked links do not count toward these limits. Similar links can still be
created when separate access or snapshots are needed.

Creating, changing, refreshing, revoking or permanently deleting a link from a
board records an audit event in the server database. The record keeps the
actor, time and link settings without storing the access token, and survives
removal of the link. Events before this audit was introduced cannot be
reconstructed.

`Create link` copies the new link to your clipboard. The active-links list
lets you `Copy link`, copy an `Embed code` (an `<iframe>` snippet), `Refresh`
a snapshot, or `Revoke` a link. A revoked or expired link stops working, and
a visitor already watching a live link is disconnected. Refreshing a snapshot
replaces public content, so it follows the board's `share.update` policy: a
PAT on a board that requires approval gets `409 approval_required` and must
retry with `X-Approval-Id`; the applied refresh is audited.
Select Live or Snapshot to see links of that type.

`Edit` changes a link's label, comments and attachments visibility, and
expiry. Its mode and `/s/<token>` stay fixed. Changing what a live link shows
asks for confirmation before saving, and the update is audited like the other
link changes.

When copying an embed code, choose System, Light or Dark. System follows the
visitor's device preference; Light and Dark keep a fixed appearance. The
embedded board does not automatically follow a theme chosen on the host site.

![A live share link opened without an account: the board read-only, marked Live · read-only.](/screens/public-share.png)

A visitor to a live link sees `Live · read-only`; a snapshot shows
`Shared · read-only`. The link address ends in `/s/<token>`.

## Global search

`Global search`, or Ctrl+K (Cmd+K on a Mac), searches card titles,
descriptions, labels, checklist items, comments and visible attachment file
names across every board. Detached and inline uploads are not searchable
because they cannot be revealed in the card's attachment list. Comment and file
matching needs a server connection; in local mode only the data stored in the
boards is searched.

Results are grouped into `Cards` and `Boards`, and every row carries a text
type badge — `Card`, `Board`, `Comment` or `Attachment` — so the reason for the
hit is visible and announced, not conveyed by colour. A card result shows a
`Board › Column` breadcrumb, its label chips and a snippet of the matching
description, checklist item, comment or file name. Archived items carry an
`Archived` badge. Use the arrow keys to move and Enter to open.

Opening a card takes you to its board with the card's dialog open. A comment
or attachment hit also carries the exact row in the URL (`?card=…&comment=…`
or `&attachment=…`); the dialog scrolls to and highlights that row. If the row
is no longer in the loaded thread or attachment list — for example it was
deleted, or it sits beyond the first page of older comments — the card opens
normally, so the fallback is always the card itself.

Each group shows up to 20 matches. When a group has more, its heading shows
`20 of N` and the footer offers `Show all results`; the list then scrolls
inside the palette. Capping happens per group, so a board hit is never hidden
under a long list of card hits.

`Show all results` expands at most 200 matches per group and keeps both the
keyboard selection and the scroll position. If more than 200 remain, the
heading keeps showing `shown of N`. While other boards are still loading, the
heading says `20 of N loaded`, so a partial total is not mistaken for the whole
workspace. The server lookup for comments and files is also capped at 200
matches; when more exist, the palette says how many of the total it shows.

## The board filter bar

The filter bar sits above the board. Its search box matches a card's title,
description, labels and checklist items locally; press `/` anywhere on the
board to focus it. Press Escape once to clear the query and again to leave the
box.

In server mode the board search also reaches comments and attachment file
names: after a short pause the server adds those cards, while every other
active facet (due date, labels, assignee and so on) still applies. This extra
lookup is skipped offline and in local mode, where only text stored in the
board matches and everything keeps working as before.

![The faceted filters: due date, labels, priority, assignee, links and created.](/screens/filters.png)

The `Filters` button opens the faceted filters:

- `Due date`: `Any due date`, `Overdue`, `Due soon (≤24 h)` or `No due date`.
- `Labels`: pick any labels, choose whether cards must match `All` or `Any`,
  and include cards with `No label`.
- `Priority`: pick one or more levels.
- `Assignee`: pick members, or `Unassigned`.
- `Links`: `Blocked` cards, or cards with links (`Has links`).
- `Created`: `Any time`, `Today`, `Last 7 days`, `Last 30 days` or a specific
  `On date…`.

Active filters appear as removable chips, and the bar shows a result count and
a `Reset filters` button. While any filter is active, dragging is disabled.

## Keyboard shortcuts

Press `?` anywhere outside a text field, or click the keyboard icon in the
header, to open the cheat sheet. It shows the shortcuts available in
the current view. Letter shortcuts follow the typed letter on Latin layouts
and the physical key position on Russian layouts. Use the key that types
`?` on your layout to open the cheat sheet. Undo and redo pause while a
dialog or menu is open.

![The keyboard shortcut cheat sheet.](/screens/shortcuts.png)

| Action | Keys |
| --- | --- |
| Search across boards | Ctrl+K or Cmd+K |
| Focus the board filter (Board, Calendar and Table) | / |
| Undo | Ctrl+Z or Cmd+Z |
| Redo | Ctrl+Shift+Z, Ctrl+Y or the Cmd equivalents |
| New card (Board view, with edit access) | N |
| New column (Board view, with edit access) | C |
| Next card (Board view) | J |
| Previous card (Board view) | K |
| Open selected card (Board view) | E or Enter |
| This cheat sheet | ? |
| Close overlay / cancel | Esc |

Ctrl+click, Cmd+click or a middle click on a card opens it in a new tab.
