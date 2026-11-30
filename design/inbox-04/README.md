# INBOX-04 — `/inbox` visual evidence

Screenshots for the real personal-inbox page (`/inbox`). They are full-viewport
captures from Chromium (Playwright), not element crops, against a disposable
local API stand-in. The populated state returns two pending invitations, five
unread updates across mentions/approvals/system, and three read history rows;
the `empty` state returns zero rows and zero invitations. RU captures use
Russian board, invitation and notification-row data (the guard in
`measurements.json` records `rowHasCyrillic: true`).

## Matrix

- **EN light, every width** — `all-*`, `invitations-*`, `approvals-*`,
  `empty-*` at widths **375, 390, 768, 1440, 1920, 2560**.
- **EN light, 390 + 1440** — additional `mentions-*`, `system-*`,
  `empty-mentions-*`, `empty-invitations-*`, `empty-approvals-*` and
  `empty-system-*` captures for the tabs and empty states not covered by the
  core four-state matrix.
- **EN dark, 375 + 390 + 1440** — the core four states.
- **RU light and RU dark, 390 + 1440** — the core four states.

Heights: 375×844, 390×844, 768×1024, 1440×900, 1920×1080, 2560×1440. File
names are `<state>-<width>-<theme>-<lang>.png`. `empty-*` is the All-tab empty
state; the tab-specific variants carry the tab name.

## Claim → evidence

| Claim | Evidence |
| --- | --- |
| Real page header: eyebrow, title, one-line explanation, Unread only / Mark all read / Settings; actions wrap under the title on small screens | `all-1440-light-en.png`, `all-768-light-en.png`, `all-390-light-en.png`, `all-390-light-ru.png` |
| Five tabs in one row with counts and active underline; long labels at 768, fully visible 11 px compact labels at 375/390 (counts stacked below at ≤440 px, no ellipsis) | `all-768-light-en.png`, `all-375-light-en.png`, `all-390-light-en.png`, `all-390-light-ru.png`; `measurements.json` `labelsFit` |
| All shows grouped sections plus read history under **Earlier** | `all-1440-light-en.png`, `all-1920-light-en.png`, `all-2560-light-en.png` |
| Mentions and System tabs render their own rows | `mentions-1440-light-en.png`, `system-1440-light-en.png` |
| Invitations hide Unread only / Mark all read, keep the separation note, and show decision cards without an unread dot | `invitations-1440-light-en.png`, `invitations-390-light-en.png`, `invitations-390-light-ru.png` |
| Invitation Accept/Decline are 44 px and stack full-width at 390 | `invitations-390-light-en.png`, `invitations-390-dark-ru.png`; measured `inviteButtonHeight: 44` |
| Approvals banner + Open Agents, approval rows, no approve/reject controls | `approvals-1440-light-en.png`, `approvals-390-light-en.png`, `approvals-1440-dark-en.png` |
| Desktop right rail with At a glance + notification settings + How this works, hidden below 1080 | `all-1440-light-en.png` (rail); `all-768-light-en.png` (no rail); `measurements.json` rows 1079/1080 |
| Tab-specific empty state with primary action + settings link | `empty-1440-light-en.png`, `empty-1440-dark-en.png`, `empty-1440-light-ru.png`, `empty-1440-dark-ru.png`, `empty-mentions-1440-light-en.png`, `empty-invitations-1440-light-en.png`, `empty-approvals-1440-light-en.png`, `empty-system-1440-light-en.png` |
| Dark-theme empty CTA and count badges pass contrast | `empty-1440-dark-en.png`, `empty-1440-dark-ru.png`, `all-1440-dark-en.png`, `all-390-dark-ru.png`; `measurements.json` contrast rows |
| Light and dark theme use the existing tokens | `all-1440-dark-en.png`, `all-1440-dark-ru.png`, `invitations-390-dark-ru.png` |
| EN/RU copy, short RU tab labels, pluralized counts, Russian row data | `all-1440-light-ru.png`, `all-390-light-ru.png`, `all-1440-dark-ru.png`; `rowHasCyrillic: true` |
| No horizontal overflow and all five compact labels fully visible at 375/390 | `all-375-light-en.png`, `all-390-light-en.png`; `measurements.json` (`overflow: false`, `tabsFit: true`, `labelsFit: true`, label scroll/client widths per tab) |

## Measurements

`measurements.json` has two sections:

- `viewports` — document/page scroll width vs. viewport (`overflow`), right-rail
  visibility, tab boxes (`tabsFit`), visible label overflow (`labelsFit` plus
  per-label scroll/client widths), invitation action height, `rowHasCyrillic`
  for RU, and axe-core violations. Checked at 375, 390, 768, 1079, 1080, 1440,
  1920 and 2560 (EN light), plus 375 dark EN and 390/1440 dark RU.
- `contrast` — real Chromium axe-core runs in dark **EN and RU** at **390 and
  1440**, including `color-contrast`, for populated All/Mentions/System/
  Approvals (the banner) and all five empty states (All, Mentions, Invitations,
  Approvals, System). Every row reports zero violations.

The rail is absent at 1079 px and present at 1080 px. The 390/768 rows report
44 px action buttons; desktop rows use the 32 px compact action.

## Deferred scope

- Only the newest 50 notifications are listed on the page. Cursor pagination /
  an **Older** control is a documented INBOX-04 follow-up (the API cursor
  exists; this page does not expose it yet).
- Unit tests cover unknown-tab normalization, mark-on-open vs. modifier/middle
  click, tab-scoped mark-all, stale mutation refetches, notification-error
  isolation on Invitations, invitation accept/decline success and 409/404/
  network retention, mark-unread/copy-link, focus on route entry, tab roving
  focus, and the jsdom axe check. A real Chromium contrast test for the five
  dark empty states and the Approvals banner lives in
  `e2e/tests/app/collaboration/inbox-page-contrast.spec.ts`.
