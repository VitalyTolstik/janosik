# INBOX-06 — rich mention notification rows

Visual evidence for the richer `comment.mention` row rendered by the shared
`InboxPanel` in both the bell preview and the `/inbox` page. Captures are
full-viewport Chromium screenshots (not element crops) against a disposable
API stand-in: the same React app, real tokens, fonts and responsive layout, with
the notification response exchanged for deterministic mention data.

## What the row shows

```
[@]  Anna Meyer mentioned you                    2m  •
     Checkout flow copy · Website Redesign
     “Could you take a look at the empty-state copy, @You? …”
     [Mention]  Open comment
```

- The actor is the title (`{{name}} mentioned you`), followed by the card and
  board context (card first, board secondary).
- The excerpt is plain text supplied by the new `data.excerpt` (max 160 chars),
  limited to **1 line in the bell** and **2 lines on `/inbox`**.
- The signed-in recipient's own token is rendered as **`@You` / `@Вы`** with a
  subtle highlight. It is text, not a nested link; the whole row remains one
  anchor to `/board/:boardId?card=:cardId&comment=:commentId`.
- The unread dot, screen-reader “Unread”, relative time, category pill,
  “Open comment” hint, row menu and mark-on-open/modifier-click behaviour are
  unchanged (INBOX-02/03/04 contracts).
- Legacy rows — new `data` fields absent — keep their stored localized
  `title`/`body` and render exactly as before (`page-legacy-*`).

## Matrix

- Widths **390, 768, 1440, 1920**; themes **light, dark**; locales **EN, RU**.
- Heights: 390×844, 768×1024, 1440×900, 1920×1080.
- States, 16 captures each (80 total):
  - `bell-rich` — bell open on a page with two rich mention rows.
  - `page-rich` — `/inbox` with two rich mentions, an approval and a read
    assignment.
  - `page-legacy` — `/inbox` with a pre-INBOX-06 mention row (ids and
    `authorName` only).
  - `page-long` — 160-char excerpt and long card/board titles.
  - `bell-long` — the same long excerpt in the compact preview.
- File names are `<state>-<width>-<theme>-<lang>.png`.

## Claim → evidence

| Claim | Evidence |
| --- | --- |
| Rich mention row: actor, “mentioned you”, card · board, excerpt, pill and hint | `bell-rich-390-light-en.png`, `page-rich-1440-light-en.png`, `page-rich-1920-dark-ru.png` |
| Excerpt is one line in the bell and two lines on the page | all `bell-*` vs `page-*` captures; `measurements.json` `excerptLines` (bell 1, page 2) |
| `@You` / `@Вы` is highlighted, not a link, and the row still has one anchor | `page-rich-390-light-en.png`, `page-rich-390-dark-ru.png`, `bell-long-768-dark-en.png`; measured `youText` on 64 rich captures |
| Long excerpt truncates with an ellipsis; card/board context truncates before wrapping | `page-long-390-light-en.png`, `page-long-390-light-ru.png`, `bell-long-390-dark-ru.png`; measured `contextClipped: true` at 390 |
| Legacy row falls back to the stored localized title/body with no invented context/excerpt | `page-legacy-390-light-en.png`, `page-legacy-1440-dark-ru.png`; measured `richContextPresent: false` on all 16 legacy captures |
| Unread dot, “Unread”, relative time, mention pill and deep-link hint survive | every rich capture; `page-rich-390-dark-en.png` (two unread dots), `page-legacy-1440-dark-ru.png` (fallback row still unread) |
| Deep link keeps `card` + `comment` | row anchors expose `/board/:boardId?card=…&comment=…`; covered by the UI tests and visible in the DOM during capture |
| Light/dark and EN/RU use existing tokens and localized copy | all matrix files; `page-rich-1440-dark-ru.png`, `bell-rich-390-light-en.png` |
| No horizontal overflow at any width/locale/theme | every row in `measurements.json` reports `docOverflow: 0` |
| No application console errors during the matrix | `measurements.json` `consoleErrors: []` |

## Measurements

`measurements.json` contains one row per capture (80) with:

- `docOverflow` — document scroll width minus client width.
- `mentionTitle`, `contextText`, `youText`, `excerptText`, `rowText`.
- `contextClipped` — whether the single-line card · board context ellipsizes.
- `excerptHeight`, `excerptLineHeight` and the class list, from which the
  README’s `excerptLines` claim is derived (1 in bell, 2 on page).
- `richContextPresent` / `excerptPresent` — false for the legacy state.
- `panelBox` — the open bell panel box, for reviewers checking the 456 px
  preview and the phone sheet.

Summary: 80 captures, 0 console errors, 0 horizontal overflow, 64 rich rows
with `@You`/`@Вы`, 16 legacy rows without the new fields.

## Deferred / residual risks

- `@You` matching uses the signed-in account’s display name (or email local
  part, the same rule as the composer). A mention written under an older name
  that no longer matches will stay `@OldName`; the row still renders.
- New rows store `boardTitle` / `cardTitle` as a write-time snapshot. Renames
  after the notification do not rewrite old rows until INBOX-11 (card
  lifecycle cleanup).
- Email is unchanged and intentionally excerpt-free: the snapshot is in-app
  only.
- The capture stack is a disposable API stand-in, not a live backend; the
  backend row extraction and the email boundary are covered by unit tests.
