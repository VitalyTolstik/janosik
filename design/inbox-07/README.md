# INBOX-07 — description mention policy

Visual evidence for the two affected description viewers:

- **`card-*`** — the authenticated card dialog in its read-only/VIEWER state
  (the `DescriptionEditor` viewer used by card detail, card peek and previews).
- **`public-*`** — the public share/embed card panel opened from `/s/:token`.

The cards were opened on a disposable local board with a description that
contains one known-member mention (`@Visual Owner`), one unknown pasted token
(`@Ghost`) and no external link. The public share is a snapshot of that board.
The viewer account has the `VIEWER` role, so the card dialog is genuinely
read-only; the public route runs without a session. Captures are full-viewport
Chromium screenshots (not crops) against the real app and local API.

## Preview surfaces (search / admin / epic)

The same fixture board also covers the plain-text previews that used to leak
clipped mention tokens (32 additional captures):

- `search-<width>-<theme>-<lang>.png` — GlobalSearch palette with the query
  `launch`, which sits **after** the mention. The snippet must read
  `@Visual Owner` and must not show `janosik.invalid`, a `mention/<id>` path or
  a user-id fragment. Widths 390/768/1440/1920 × EN/RU × light/dark.
- `admin-<width>-<theme>-<lang>.png` — the master card detail `DESCRIPTION`
  panel. Widths 390/1440 × EN/RU × light/dark.
- `epic-<width>-<theme>-<lang>.png` — the epic detail description. Same
  390/1440 matrix.
- `preview-measurements.json` — one guard row per capture checking
  `leaked` (`janosik.invalid`, `/mention/`, `cmx…` ids, `visual-owner-123`,
  `ghost-user`) against both `innerText` and `innerHTML`, plus
  `containsLabel` for `@Visual Owner`. The shared redactor also handles
  malformed and oversized tokens before the snippet is cut. It also records an
  axe WCAG A/AA/2.1 AA run for every capture. The run reported 32 captures,
  0 leaks, 0 missing labels, 0 console errors and 0 axe violations.

## Matrix

- Widths **390, 768, 1440, 1920**; themes **light, dark**; locales **EN, RU**.
- Heights: 390×844, 768×1024, 1440×900, 1920×1080.
- 32 state captures: `card-<width>-<theme>-<lang>.png` and
  `public-<width>-<theme>-<lang>.png`.
- 2 interaction captures: `card-profile-1440-light-en.png` and
  `public-profile-1440-light-en.png` (the profile opened by clicking the
  known mention).
- `measurements.json` has one row per state plus the interaction, axe and
  notification checks.

The card/description data stays in English in RU captures; the surrounding
application chrome, dialogs and profile are localized by `?lng=ru`.

## Claim → evidence

| Claim | Evidence |
| --- | --- |
| A known mention renders as an `@Name` chip/link in the card read view and in the public share | all `card-*` and `public-*`; `measurements.json` `mentionCount` (2 in card, 1 in public), `mentionTexts` |
| Clicking the mention opens the member profile instead of navigating to `janosik.invalid` | `card-profile-1440-light-en.png`, `public-profile-1440-light-en.png`; `interactions.*.profileName = "Visual Owner"`, `navigated = false`. The public profile is the sanitized name/avatar card; role, access and email are not on the public roster |
| Keyboard activation does the same (focus + Enter) | `interactions.privateKeyboard.profileName = "Visual Owner"` |
| An unknown pasted token never becomes a navigable link | public captures show `@Ghost` as plain text (`publicUnknownLinks = 0`); the private chip opens only the profile fallback (`interactions.privateUnknown.profileName = "Profile"`, URL unchanged) |
| The reserved address never appears as visible description text | `measurements.json` `rawInvalidVisible: false` on all 32 states; `interactions.publicInvalidText = false` |
| No notification or inbox row is created by description mentions | `notifications.total = 0`, `notifications.mentionRows = 0` for the viewer after the whole matrix |
| No horizontal overflow at any width | `measurements.json` `docOverflow: 0` and `dialogOverflow: 0` on every state |
| Dark and light themes use the existing tokens; the public mention link keeps AA contrast and is underlined | all `*-dark-*` / `*-light-*`; axe-core reports **0 violations** on all 32 states |
| No application console errors from the changed surfaces | `consoleErrors: []` (the known anonymous-boot 401 and the pre-existing `CardContextMenu` ref warning are filtered as noise) |
| A search query after a mention never shows a clipped URL/id | all `search-*`; `preview-measurements.json` guard `leaked: false`, `containsLabel: true` |
| The highlighted query stays legible in both themes | all `search-*`; `preview-measurements.json` `axe` has 0 violations on the palette surface (`text-foreground` on the warning tint) |
| Admin and epic plain-text descriptions strip mention markup | all `admin-*` / `epic-*`; guard rows report `@Visual Owner` and no raw token |

## Measurements

`measurements.json`:

- `screenshots` — the 34 PNG names.
- `axe` — WCAG 2 A/AA/2.1 AA results for the open dialog at every state.
  All 32 are empty. Earlier iterations caught two contrast/underline problems
  in the new public mention link; the final link uses the theme-aware
  `--tab-text` token and a permanent underline.
- `interactions` — expected profile name and `navigated: false` for the known
  mention, the unknown-token fallback, keyboard activation and the public
  viewer.
- `notifications` — zero viewer notifications after the matrix.
- per-state rows — `docOverflow`, `dialogOverflow`, `mentionCount`,
  `mentionTexts`, `mentionHrefs`, `rawInvalidVisible`.

## Residual risks / notes

- The public roster is intentionally limited to accepted members. A mention of
  someone the public roster cannot resolve stays plain `@Name` text (the
  `@Ghost` case); it never links and never navigates.
- Description content itself is not localized by the app; only the surrounding
  UI follows the EN/RU locale.
- The visual board/share are local fixtures created for this capture and are
  not part of the product data model or schema.
