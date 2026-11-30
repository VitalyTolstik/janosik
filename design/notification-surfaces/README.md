# Notification surfaces — evidence

Screenshots for the two notification cards, captured against the reproducible
review stack (`backend :3002`, UI `:5181`, database
`janosik_notifications_review`). Start/stop and seed details live in the
git-ignored `.artifacts/visual-review/README.md` of the delivering worktree.

- `announcements-*` — bottom-right announcement stack (four tones, info with a
  working "View details" CTA, long warning body).
- `toasts-*` — top-right toast stack with Success / Error / Warning / Info.
- `admin-preview-*` — the same `AnnouncementCard` in the constrained faux-corner
  preview of the master panel.

Widths: 390 and 1440 CSS px. Themes: `.dark` and light. The screenshots were
taken after the final commit; the board toolbar remains visible above the toast
stack, and the phone/desktop headers are not covered.
