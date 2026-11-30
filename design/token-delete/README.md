# Revoked API key deletion (JC-088) — visual evidence

Captured from the account panel at `?account=tokens` against a disposable local
Postgres database, with one active key and one revoked key. These are full
viewport captures, not element crops.

- `390-*`: 390×844 viewport. The account panel is full-width on phone.
- `768-*`: 768×1024 viewport. The account dialog is 744 px wide
  (`w-[calc(100vw-1.5rem)]`), leaving a visible backdrop; the `max-lg` 44 px
  text-button actions are shown.
- `1440-*`: 1440×900 viewport, centered 768 px account dialog.
- `*-light-*`, `*-dark-*`: app theme.
- `*-en`, `*-ru`: UI language.
- `*-confirm-*`: delete confirmation dialog (EN and RU at 390/1440).
- `1440-after-delete-dark-en.png`: revoked row gone, active row intact.
- `1440-after-reload-dark-en.png`: still gone after a full page reload.
