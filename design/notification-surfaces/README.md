# Notification surfaces — evidence

Screenshots for the two notification cards, captured against the reproducible
review stack (`backend :3002`, UI `:5181`, database
`janosik_notifications_review`). Start/stop and seed details live in the
git-ignored `.artifacts/visual-review/README.md` of the delivering worktree.

## Latest evidence (`evidence/`)

- `announcements-{390,1440}-{light,dark}.png`, `announcements-2560-light.png` —
  bottom-right announcement stack, no toast.
- `announcements-390-no-toast-light.png` — four cards at 390 with the explicit
  **Earlier announcements** control; newest card pinned to the corner, older
  cards reachable by the control/scroll.
- `toasts-{390,1440}-{light,dark}.png` — top-right toast stack with Success /
  Error / Warning / Info. The underlying announcement corner is visible because
  both surfaces coexist; these are not isolated toast-only captures.
- `combined-{1,4}-toast-{390,768,1024,1440}-light.png` — both surfaces visible.
  The announcement stack is capped against the measured toast bottom; no
  intersections.
- `combined-4-toast-2560-light.png` — 2560×1440.
- `landscape-844x390-{no-toast,1-toast,4-toasts}-light.png` — short landscape.
  The stack is bounded to the remaining space; its top is pinned so the newest
  title and X stay visible even when the full card does not fit. No expand
  panel, no z-index exception: the stack stays at z-45 below modals and toasts.
- `landscape-844x390-{1-toast,4-toasts}-earlier-light.png` — the compact
  36×36 **Earlier** handle shown when the stack is below the inline threshold;
  clicking it scrolls the 76/56 px window to the oldest success card, whose
  44×44 X is then hit-testable.
- `threshold-390x780-4-toasts-light.png`,
  `threshold-390x844-4-toasts-light.png` — the 127/139 px boundary. At 127 px
  the absolute compact handle is used and 12 repeated samples kept one stable
  state; at 139 px the inline Earlier button is used.
- `pointer-390-no-toast-light.png`, `pointer-390-4-toasts-light.png` — the
  click-through check. At 390 no-toast a gap click hits the board card
  `Polish release notes card`; `pointer-390-no-toast-after-gap-click.png`
  shows the resulting card dialog. With 4 toasts only the newest card
  intersects the 139 px window, so no inter-card gap is exposed.
- `z-order-modal-844x390-4-toasts-light.png` — a card dialog (z 50) with four
  toasts (z 60) above it; the announcement shell stays below both at z 45.
- `admin-users-{390,768}-4-toasts-light.png`,
  `admin-board-detail-{390,768}-4-toasts-light.png`,
  `admin-card-detail-{390,768}-4-toasts-light.png` — measured chrome inset on
  real admin pages with below-fold tables.
- `measurements.json` — geometry for no-toast, 1 and 4 toasts, landscape and
  admin surfaces, plus the scroll/X checks.

The toast top inset measures only explicit top chrome (header, board toolbar,
admin page header, top-of-viewport sticky table head) and is clamped so at
least one toast card plus the announcement reserve remains on screen.
Below-fold tables cannot push a toast off-screen. The announcement shell caps
itself against the measured toast bottom and chrome top, keeps the newest card
at the corner, and exposes **Earlier announcements**: inline above 132 px of
stack, and as an absolute compact handle below it. The compact handle does not
change the stack height, so the 80–131 px feedback range is stable. The
compact/expand disclosure was removed: the shell stays at `z-45`, below modals
(`50`) and toasts (`60`), and there is no focus transfer or `aria-expanded`
state to manage. The scroll container remains `pointer-events: none`; cards and
the compact handle are interactive, and wheel/touch over a card scrolls the
stack. Browser hit-tests in the 390 no-toast and 4-toast gaps land on the
board, not the announcement stack.

Admin 390: the page header/search/filters are clear; a toast may cover the
first data row (non-blocking). Admin 768: table header is clear.

## Admin preview

`admin-preview-{390,1440}-{light,dark}.png` show the same `AnnouncementCard`
in the constrained faux-corner preview of the master panel.
