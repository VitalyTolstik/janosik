# INBOX-05 — first-class invitations and the board-switcher shortcut

Visual evidence for the invitation surfaces delivered by INBOX-05. Captures are
full-viewport Chromium screenshots (not element crops) against a disposable
local stack: two pending board invitations are created for a verified invitee
who already belongs to one board, then one is accepted and the last one is
declined through the real UI.

## What was audited vs. added

INBOX-03/04 already shipped the shared `InboxPanel` with the Invitations tab,
the pinned “Waiting for you” block in All, inline 44 px Accept/Decline, hidden
read actions on the tab, and badge math that includes pending invitations. The
audit found one shared-surface gap: a failed notification fetch painted its
retry banner over the bell's Invitations tab. That is fixed in
`NotificationsBell` (`unavailable` is tab-scoped) and covered by a unit test.

INBOX-05 adds:

- **BoardSwitcher shortcut** — a “Pending invitations (N)” row rendered only
  for a confirmed positive count, opening `/inbox?tab=invitations`. It closes
  the switcher, is keyboard-activatable, is 44 px at touch widths, and leaves
  search, board groups, the archived section and create actions untouched.
  Invitations are fetched when the panel opens, on window focus/visibility and
  when a decision happens elsewhere; a failed first load shows a small retry
  row instead of a false zero.
- **Count convergence** — a tiny typed event (`utils/invitations-events.ts`)
  lets the bell, `/inbox` page and switcher drop an accepted/declined card
  optimistically and refetch, without a reload or a stale-zero flash. The
  emitter is skipped by its own listener, so one decision does not fan out
  into duplicate self-requests.
- **Dark-theme contrast** — the bell footer/“more” links now use the existing
  `--tab-text` token instead of `text-primary`; real Chromium axe reports zero
  contrast violations on the dark bell panel.

## Matrix

- **390, 768, 1440** × **light, dark** × **EN, RU**.
- States: `switcher-2`, `switcher-1` (after accepting the VIEWER invitation),
  `switcher-0` (after declining the last one), `invitations-2` (Invitations
  tab), `accepted-1`, `declined-0`, and `badge-2` (bell open on the board,
  header badge visible).
- File names are `<state>-<width>-<theme>-<lang>.png`, 84 captures total.
- Heights: 390×844, 768×1024, 1440×900.

## Claim → evidence

| Claim | Evidence |
| --- | --- |
| Switcher row appears only at N>0, shows the count and opens `/inbox?tab=invitations` | `switcher-2-390-light-en.png`, `switcher-0-390-light-en.png`; `measurements.json` rows 36 switcher checks |
| Row is 44 px at 390/768 and 40 px on desktop; label has no clipping or horizontal overflow | `switcher-2-390-light-en.png`, `switcher-2-768-light-ru.png`, `switcher-2-1440-dark-ru.png`; measurement `row.height`, `label.clipped`, `docOverflow` |
| Keyboard shortcut lands on a real destination and moves focus to the page title | `measurements.json` `shortcut-keyboard.activeElementId = inbox-page-title` |
| Invitations keep their dedicated tab, pinned block, no read state, no notification rows | `invitations-2-1440-light-en.png`, `accepted-1-390-dark-ru.png`; measurement `notificationRows: 0`, `unreadDots: 0`, `readActions: false` |
| Accept/Decline are 44 px on touch and inline on desktop | `invitations-2-390-light-ru.png`, `invitations-2-1440-dark-en.png`; measurement `accept/decline.height` |
| Bell badge includes invitations and its aria label spells out both numbers | `badge-2-390-light-en.png`, `badge-2-1440-dark-ru.png`; measurement `badge: "2"`, `ariaLabel` |
| Accept removes the card and the counter converges; decline reaches zero | `accepted-1-390-light-en.png`, `declined-0-1440-dark-ru.png`, `switcher-1-*`, `switcher-0-*` |
| Light/dark and EN/RU use the existing tokens and localized copy | all matrix files; axe rows in `measurements.json` |
| Axe/keyboard: zero WCAG A/AA violations on switcher, Invitations tab and bell at 390/1440, both themes and languages | `measurements.json` `axe` (24 scans, zero violations) |
| No horizontal overflow in the switcher, Invitations tab or bell | every `checks[]` row has `docOverflow: 0` |

## Measurements

`measurements.json` contains:

- `checks` — 84 viewport rows (`switcher`, `inbox`, `bell`) plus keyboard
  focus checks. Each row records the dialog/row boxes, count text, label
  clipping, invitation counts, read-action visibility, button heights,
  badge text/aria and document overflow.
- `axe` — 24 real-Chromium axe-core scans (WCAG 2A/2AA/2.1AA) of the open
  switcher, the Invitations page and the open bell at 390/1440, dark/light,
  EN/RU.
- `consoleErrors` — only the two expected anonymous `/auth/refresh` 401s from
  the first unauthenticated paint; no application errors.
- `screenshots` — the exact file list.

## Deferred scope

- Real-time urgency still depends on the existing 30 s focus-aware poll
  (INBOX-09); the cross-surface event only covers decisions made in this tab.
- No invitation email or history (INBOX-10, out of scope here).
- The page still lists the newest 50 notifications; cursor pagination is an
  INBOX-04 follow-up.
