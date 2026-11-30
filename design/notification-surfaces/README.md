# Notification surfaces — evidence

Screenshots for the two notification cards, captured against the reproducible
review stack (`backend :3002`, UI `:5181`, database
`janosik_notifications_review`). Start/stop and seed details live in the
git-ignored `.artifacts/visual-review/README.md` of the delivering worktree.

## Latest evidence (`evidence/`)

- `announcements-390-light.png`, `announcements-390-dark.png`,
  `announcements-1440-light.png`, `announcements-1440-dark.png` — bottom-right
  announcement stack (four tones, CTA, long warning body), no toast.
- `toasts-390-light.png`, `toasts-390-dark.png`, `toasts-1440-light.png`,
  `toasts-1440-dark.png` — top-right toast stack with Success / Error /
  Warning / Info.
- `combined-1-toast-{390,768,1024,1440}-light.png` and
  `combined-4-toast-{390,768,1024,1440}-light.png` — both surfaces visible at
  once. The announcement stack is capped against the measured toast bottom and
  scrolls when needed; the toast region never intersects it.
- `admin-768-4-toasts-light.png`, `admin-390-4-toasts-light.png` — the same
  toast region on an admin table, below the page header/search/filter/table
  header.
- `measurements.json` — exact geometry for 1 and 4 toasts at 390/768/1024/1440
  plus the admin surfaces.

The toast top inset is measured from the real header/board toolbar/admin page
header/table head, not a hard-coded 232/112 px. The announcement stack's
`max-height` follows `--janosik-toast-stack-bottom` and
`--janosik-toast-top-base`, so a taller toast stack shrinks it and the older
cards stay reachable by scrolling the stack.

## Older preview captures

`admin-preview-{390,1440}-{light,dark}.png` show the same `AnnouncementCard` in
the constrained faux-corner preview of the master panel. The card itself did
not change after the review fixes; they remain valid preview evidence.
