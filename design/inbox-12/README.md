# INBOX-12 — typography, i18n, docs, a11y and visual regression

Evidence for JC-040, stacked on INBOX-11. It covers the header bell, the full
`/inbox` page, every tab, empty/loading/error states, profile notification
settings, the RU board-switcher retry row and 200 % zoom.

## What changed

The inbox surfaces now use the app's existing type scale
(`ui/src/index.css`): body 14 px, labels 13 px, meta 12 px. No inbox surface
uses 9/10/11 px text any more.

| Surface | Before | After |
| --- | --- | --- |
| Tab labels | `text-[11px]` (11 px) | `text-ui-label` (13 px) |
| Tab counters | `text-[11px]`, 16 px pill | `text-ui-meta` (12 px), 18 px pill |
| Section headers / page eyebrow | `text-ui-micro` (11 px) | `text-ui-meta` (12 px) uppercase |
| Section counter | `text-ui-micro` + `text-muted-foreground/80` (~3.96:1) | `text-ui-meta` + `text-muted-foreground` (passing token) |
| Row timestamps | `text-ui-micro` (11 px) | `text-ui-meta` (12 px) |
| Mention / body excerpts | `text-ui-label` (13 px) | `text-ui-body` (14 px) |
| Category & lifecycle pills | 12 px (`text-ui-micro` parent) | `text-ui-label` (13 px) |
| Invitation kicker | `text-ui-micro` (11 px) | `text-ui-meta` (12 px) uppercase |
| Bell badge | `text-ui-micro` (11 px), `99+` cap | `text-ui-meta` (12 px), true 3-digit count, `bg-action-danger` |
| EN compact Approvals label | `Approvals` (63/64 px at 384 CSS) | `Appr.` (33/33 px) |
| RU board-switcher retry | one-line `truncate` | wraps at 14 px, no clipped label |
| Profile notification controls | already 13 px labels / 12 px hints | verified, unchanged |

Responsive tabs no longer shrink their font:

- The bell shows the short labels (`Invites` / `Пригл.`) and a stacked counter
  at every width.
- `/inbox` stacks the counter below the label below 640 px and uses short
  labels there; at 640 px+ the full label and counter share a row.
- The EN short label for Approvals is `Appr.` (not the full word): at 384 CSS
  the old `Approvals` inner span was 63/64 px and ellipsized by 1 px. `Appr.`
  measures 33/33 px; RU `Согл.` already fit.
- A 3-digit counter fits at 441 px; the matrix includes 390, 441 and 1440.

Other fixes:

- Long actor names truncate on one line while the localized action
  („mentioned you“ / «упомянул(а) вас») stays on the second line inside the
  2-line clamp.
- `viewerMentionLabels` also derives the composer's sanitized label
  (`sanitizeMentionLabel`: strips brackets, backslashes, angle brackets and
  backticks, and collapses whitespace), so a
  profile name such as `Alice [QA]` matches the stored `@Alice QA`.
- Mention snapshot strings are trimmed by `stringField`.
- The bell badge uses a contrast-passing danger fill; the error message uses
  the light/dark `--agent-tone-danger` token.
- Docs: EN/RU collaboration guide now covers the full inbox, tab semantics,
  mention policy, invitation mail, notification-email switches and the personal
  SSE stream; account guide lists the three switches; README gains a personal
  inbox highlight.

## Reproduction

```bash
# disposable visual DB (Postgres on :5433)
docker exec janosik-postgres createdb -U janosik janosik_inbox12
cd backend
DATABASE_URL=postgresql://janosik:janosik@localhost:5433/janosik_inbox12 \
  npx prisma migrate deploy
npm run build

# API on :3101 (TRUST_PROXY=1 so each browser context has its own auth bucket)
PORT=3101 DATABASE_URL=postgresql://janosik:janosik@localhost:5433/janosik_inbox12 \
JWT_SECRET=<32+ chars> TRUST_PROXY=1 node dist/main.js

# UI on :5190
cd ui && UI_API_PROXY=http://localhost:3101 npm run dev -- --port 5190

# seed + capture + axe + keyboard evidence
DATABASE_URL=postgresql://janosik:janosik@localhost:5433/janosik_inbox12 \
EVIDENCE_API=http://localhost:3101/api/v1 \
EVIDENCE_UI=http://localhost:5190 \
node design/inbox-12/evidence.mjs
```

`seed.json` is the non-secret trace (emails, board IDs); `measurements.json`
has every capture's overflow, computed font sizes, tab widths and mention
boxes; `axe.json` has all 93 axe runs; `keyboard.json` has focus checks.

## Matrix

113 full-viewport captures:

- page matrix: 390/768/1440/1920/2560 × light/dark × EN/RU;
- every tab at 390 and 1440 × light/dark × EN/RU (axe on each run);
- empty, loading, error, bell (phone sheet + desktop popover), profile settings;
- 3-digit counters at 390/441/1440 × light/dark × EN/RU;
- RU board-switcher retry at 390;
- 200 % zoom: 1440 and 768 physical viewports emulated as 720×450 and
  384×512 CSS with `deviceScaleFactor: 2` (PNG keeps the physical size).

Summary of `measurements.json`:

- **0** document/body horizontal overflow across all 113 captures;
- **0** overflowing tab buttons and **0** overflowing inner tab-label spans;
  the script asserts `scrollWidth <= clientWidth` on every visible
  `inbox-tab-label-*` / `inbox-tab-short-*` span at 384/390/441 and every other
  width (`tabLabelFailures: []`, worst 384 CSS `Appr.` 33/33);
- computed sizes: tabs 13 px, counters 12 px, section headers/counters 12 px,
  row title 14 px, excerpts 14 px, timestamps 12 px;
- the long actor name keeps the action line visible in every locale/width;
- all 24 light/dark pairs are byte-distinct captures of the real UI.

Every language pass now re-runs `localize()` before its EN/RU captures, so EN
tab/bell screenshots use EN row copy (and RU uses RU).

`axe.json`: **93 runs, 0 WCAG A/AA violations** (wcag2a/2aa/21a/21aa) over
bell/page, All/Mentions/Invitations/Approvals/System, empty/loading/error,
profile, digits and 200 % zoom, in light/dark and EN/RU. Axe's layered-background
color contrast is supplemented by `ui/src/utils/theme-contrast.test.ts`, which
now resolves `--popover` (the bell surface) through `--surface` and checks the
inbox muted/link/count/status tokens numerically in both themes.

`keyboard.json`: `/inbox` focuses the page heading; `→` moves to Mentions with
`aria-selected="true"`; `End` selects System; `Home` returns to All; a click
keeps focus on the selected tab; Escape closes the bell and returns focus to
the `notifications-bell` trigger.

Expected console noise: deliberate 503 responses for error/retry states, the
anonymous `POST /auth/refresh` 401 before sign-in, and the repository's
existing `CardContextMenu` forwardRef warning on the board behind the bell.

## Residuals

- `Notice.tsx` (global toast eyebrow) still uses the 11 px uppercase `ui-micro`
  token. It is a toast surface, not the inbox/bell/page, so it stays outside
  this card's typography change.
- The right rail body and profile hints intentionally stay at 12 px `ui-meta`;
  labels are 13 px. This matches the app's meta baseline rather than making
  every secondary line a label.
- 200 % zoom at a 390 px phone would be a 195 CSS px viewport, below the 320 px
  reflow baseline. The evidence therefore tests 768→384 CSS and 1440→720 CSS,
  where WCAG 1.4.4/1.4.10 apply.
- The inbox still lists one page (50 rows) without cursor pagination; that is
  pre-existing product scope, not a typography regression.
