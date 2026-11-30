# Notification surfaces — evidence

Screenshots for the two notification cards, captured against the reproducible
review stack (`backend :3002`, UI `:5181`, database
`janosik_notifications_review`). Start/stop and seed details live in the
git-ignored `.artifacts/visual-review/README.md` of the delivering worktree.

## Latest evidence (`evidence/`)

- `announcements-{390,1440}-{light,dark}.png`, `announcements-2560-light.png` —
  bottom-right announcement stack, no toast.
- `announcements-390-no-toast-light.png` — four cards at 390 with the explicit
  **Earlier announcements** control; the stack is pinned to the newest card and
  the older card is reachable by the control/scroll, not silently clipped.
- `toasts-{390,1440}-{light,dark}.png` — top-right toast stack with Success /
  Error / Warning / Info.
- `combined-{1,4}-toast-{390,768,1024,1440}-light.png` — both surfaces visible.
  The announcement stack is capped against the measured toast bottom; no
  intersections.
- `combined-4-toast-2560-light.png` — 2560×1440.
- `landscape-844x390-{no-toast,1-toast,4-toasts}-light.png` — short landscape.
  With toasts the announcements collapse to an explicit **Announcements (N)**
  button; `landscape-844x390-expanded-light.png` shows the scrollable panel.
  The toast stack itself scrolls inside `100dvh`; the 4th toast X was reached
  and clicked in the audit.
- `admin-users-{390,768}-4-toasts-light.png`,
  `admin-board-detail-{390,768}-4-toasts-light.png`,
  `admin-card-detail-{390,768}-4-toasts-light.png` — measured chrome inset on
  real admin pages with below-fold tables.
- `measurements.json` — geometry for no-toast, 1 and 4 toasts, landscape and
  admin surfaces, plus the scroll/X checks.

The toast top inset measures only explicit top chrome (header, board toolbar,
admin page header, top-of-viewport sticky table head) and is clamped to
`innerHeight - 120 + 8`. Below-fold tables cannot push a toast off-screen.
The announcement shell caps itself against the measured toast bottom and
chrome top, keeps the newest card at the corner, and exposes **Earlier
announcements** when content overflows. On a short viewport it collapses to
**Announcements (N)** and expands into a capped scroll panel above the
transient toasts.

Admin 390: the page header/search/filters are clear; a toast may cover the
first data row (non-blocking). Admin 768: table header is clear.

## Admin preview

`admin-preview-{390,1440}-{light,dark}.png` show the same `AnnouncementCard`
in the constrained faux-corner preview of the master panel.
