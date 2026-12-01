# INBOX-08 — mention email preference

Visual evidence for the profile switch that splits mention e-mails from
operational attention e-mails. Captures are full-viewport Chromium screenshots
(not crops) of the real React app and local API, with a disposable verified
account (`inbox08-visual@example.com`, "Visual Owner") and the production
`AccountDialog` profile section.

## What the switch does

- **`Email me about mentions` / «Письма об упоминаниях»** is a new profile
  checkbox directly below the existing attention switch.
- The in-app attention row is always written. The switch only controls the
  immediate `comment.mention` letter; approvals, assignments, quota, agent
  blocker/handoff and claim letters keep following `Attention emails`.
- Toggling is optimistic in the form state; **Save** persists through
  `PATCH /users/me/notification-settings` and the returned value is adopted
  into the auth session. A failed save rolls the checkbox back and shows a
  toast. A reload reads the persisted value from the account projection.
- The hint text explains that the in-app inbox is always available, so the
  switch cannot be mistaken for a full notification mute.

## Matrix

- Widths **390, 768, 1440, 1920**; themes **light, dark**; locales **EN, RU**.
- Heights: 390×844, 768×1024, 1440×900, 1920×1080.
- `profile-on-*` — 16 captures with the preference enabled (default).
- `profile-off-*` — 16 captures with the preference disabled and loaded from
  the server after a full page load.
- `profile-saved-*` — 8 captures (390/1440 × EN/RU × light/dark) after
  unchecking and saving: success toast, checkbox unchecked.
- `profile-reload-*` — the same 8 states after a full reload: unchecked
  persists without a toast.
- `profile-error-*` — the same 8 states with the settings PATCH forced to
  `503`: error toast and the checkbox rolled back to checked.
- `measurements.json` — one row per capture plus axe results and console
  errors.

## Claim → evidence

| Claim | Evidence |
| --- | --- |
| The profile exposes an accessible EN/RU mention-email checkbox next to the attention switch | all `profile-on-*` / `profile-off-*`; `measurements.json` `ariaLabel`, `labelText`, `hintText` match the locale copy for all 56 rows |
| The label/hint explain the in-app inbox stays available | all captures; `hintText` contains the EN/RU “in-app inbox is always available” sentence |
| Checked and unchecked states render distinctly in light and dark | `profile-on-390-light-en.png`, `profile-off-390-dark-ru.png`, `profile-on-1920-dark-ru.png`, `profile-off-1920-light-en.png`; `checked` is false for every `off` row and true for every `on` row |
| Saving persists the preference across reload | `profile-saved-*` shows the success toast; `profile-reload-*` opens unchecked after a full page load; all 8 reload rows report `checked: false` |
| A refused save rolls back and explains the failure | `profile-error-*`; all 8 error rows report `checked: true` after the 503, with the localized error toast visible |
| The switch is keyboard/assistive-technology friendly | native label + checkbox, `aria-label`, `aria-describedby`; axe reports **0 violations** on every capture (WCAG 2 A/AA/2.1 AA) |
| No layout regression at phone, tablet or desktop widths | every row reports `docOverflow: 0`, `dialogOverflow: 0` and `profileOverflow: 0` |
| The capture run has no application console errors | `consoleErrors: []` (the expected anonymous boot 401 is filtered) |

## Measurements

`measurements.json` contains:

- `screenshots` — the exact 56 PNG names.
- `measurements` — per capture: state, width, height, theme, language;
  `checked`, `ariaLabel`, `labelText`, `hintText`; document, dialog and profile
  overflow; checkbox box; axe violations; whether the error route was
  intercepted.
- `consoleErrors` — empty for the whole matrix.

Summary: **56 captures, 0 console errors, 0 horizontal overflow, 0 axe
violations**, 16 checked-on states, 16 checked-off states, 8 save + 8 reload
persistence states and 8 rollback-error states.

## Notes

- The account is a disposable local fixture; it is not part of the shipped
  seed data. The preference defaults to `true` for every account, including
  rows that existed before the migration.
- Screenshots are taken with the dialog scrolled so the mention checkbox is in
  view at 390 px; wider layouts show the full profile section unchanged.
- The visual stack uses the real API for preference reads/writes. Only the
  error captures intercept the settings PATCH to force the rollback path.
