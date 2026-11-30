# INBOX-04 — `/inbox` visual evidence

Screenshots for the real personal-inbox page (`/inbox`). They are full-viewport
captures from Chromium (Playwright), not element crops, against a disposable
local API stand-in. The stand-in returns two pending invitations, five unread
updates across mentions/approvals/system, and three read history rows; the
`empty` state returns zero rows and zero invitations.

## Matrix

- **EN, light, every width** — `all-*`, `invitations-*`, `approvals-*`,
  `empty-*` at widths **390, 768, 1440, 1920, 2560**. This is the full
  responsive matrix for the four requested states.
- **EN dark and RU light, 390 + 1440** — all four states.
- **RU dark, 390 + 1440** — all four states.

Heights: 390×844, 768×1024, 1440×900, 1920×1080, 2560×1440. File names are
`<state>-<width>-<theme>-<lang>.png`.

## Claim → evidence

| Claim | Evidence |
| --- | --- |
| Real page header: eyebrow, title, one-line explanation, Unread only / Mark all read / Settings; actions wrap under the title on small screens | `all-1440-light-en.png`, `all-768-light-en.png`, `all-390-light-en.png`, `all-390-light-ru.png` |
| Five tabs in one row with counts and active underline; long labels at 768, short labels at 390 | `all-768-light-en.png`, `all-390-light-en.png`, `all-390-light-ru.png` |
| All shows grouped sections plus read history under **Earlier** | `all-1440-light-en.png`, `all-1920-light-en.png`, `all-2560-light-en.png` |
| Invitations hide Unread only / Mark all read, keep the separation note, and show decision cards without an unread dot | `invitations-1440-light-en.png`, `invitations-390-light-en.png`, `invitations-390-light-ru.png` |
| Invitation Accept/Decline are 44 px and stack full-width at 390 | `invitations-390-light-en.png`, `invitations-390-dark-ru.png`; measured `inviteButtonHeight: 44` |
| Approvals banner + Open Agents, approval rows, no approve/reject controls | `approvals-1440-light-en.png`, `approvals-390-light-en.png` |
| Desktop right rail with At a glance + notification settings + How this works, hidden below 1080 | `all-1440-light-en.png` (rail); `all-768-light-en.png` (no rail); `measurements.json` rows 1079/1080 |
| Tab-specific empty state with primary action + settings link | `empty-1440-light-en.png`, `empty-1440-light-ru.png`, `empty-390-light-en.png` |
| Light and dark theme use the existing tokens | `all-1440-dark-en.png`, `all-1440-dark-ru.png`, `invitations-390-dark-ru.png` |
| EN/RU copy, short RU tab labels, pluralized counts | `all-1440-light-ru.png`, `all-390-light-ru.png`, `all-1440-dark-ru.png` |
| No horizontal overflow and all five tabs fit at every width | `measurements.json` (`overflow: false`, `tabsFit: true` on every row) |

## Measurements

`measurements.json` records, for each checked width/theme/locale:

- document and page scroll width vs. viewport (`overflow`),
- whether the right rail rendered (`rail`),
- whether all five tabs stay inside the tablist (`tabsFit`),
- invitation action height (`inviteButtonHeight`),
- axe-core results scoped to the inbox page (including `color-contrast`).

The rail is absent at 1079 px and present at 1080 px. The 390/768 rows report
44 px action buttons; desktop rows use the 32 px compact action. Axe reports
zero violations on every measured row.

Unit tests cover the rest of the behavioral contract that a static screenshot
cannot show: unknown-tab normalization, mark-on-open vs. modifier/middle click,
mark-all scoping, mark-unread/copy-link row menu, invitation accept/decline,
error/retry, focus on route entry, tab roving focus, and the axe check in jsdom.
