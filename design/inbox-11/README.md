# INBOX-11 — card lifecycle cleanup and legacy rendering

Visual and behavioral evidence for JC-039. The `/inbox` page is captured with
the real UI, real API and a disposable database containing three states:
normal live rows, legacy rows whose card was deleted, and rows on an archived
board.

## Cleanup contract

- `AttentionNotification.cardId` is a nullable, indexed column filled for every
  new card-scoped row: `comment.mention`, `agent.blocked`,
  `agent.needs_human`, `claim.expired` and a **single-card** `card.assigned`.
  A coalesced assignment batch stays `NULL` because it has no single card.
- Migration `20261201140000_inbox_11_notification_card_id` adds the column and
  index and backfills existing rows from `data.cardId` for the same types.
  Rows with no usable card reference stay `NULL`.
- `DELETE_CARD` and the active cards of `DELETE_COLUMN` delete every row whose
  `cardId` matches (plus the legacy `data.cardId` fallback) **and** their
  queued `NotificationMail` rows in the same transaction as the tombstone.
  Counts, category totals and cursor pagination therefore never expose a row
  whose card is gone. Restoring the card does not revive the notifications;
  users get a new notification only for a new event (same contract as a
  deleted comment).
- The hard purge removes leftover card-scoped rows by `cardId` in the same
  chunked transaction as the card; a final board purge removes every remaining
  board-scoped notification and queued letter.
- Board soft-delete removes every board-scoped notification and its queued
  letter as part of the tombstone, so a board restore cannot revive mention,
  agent, claim, assignment or approval rows.
- An archived card moved to the invisible orphan column by `DELETE_COLUMN`
  stays `cardState: "live"`; only a real card tombstone is `deleted`.
- The list DTO now carries `cardId`, `cardState` (`live`/`deleted`) and
  `boardArchived`; `markRead`/`markUnread` return the same resolved context.
  Legacy rows whose card cannot be resolved report `cardState: "deleted"`.
- No cross-user or cross-board leak: the resolver only treats a card as live
  when it belongs to the row's own board; inaccessible rows stay hidden by the
  existing board-membership filter.

## UI behavior

- **Normal row** — unchanged card/comment deep link.
- **Deleted-card row** — visible history with a `Card deleted` /
  «Карточка удалена» tag, no anchor, no copy-link action, and a per-row
  “Mark read” menu action (plus global mark-all).
- **Archived board row** — visible with an `Archived board` /
  «Доска в архиве» tag. The link uses the explicit `?card=<live-card>` route
  (mention/comment included) and copy-link preserves that URL; a multi-card
  assignment batch uses the safe `?archived=1` route. Both keep the read-only
  archived board open instead of being redirected home.
- Counts and tabs come from the API unchanged; the cleanup removes rows before
  they can be counted.

## Matrix

48 full-viewport captures (viewport size, not a crop):

- widths **390, 768, 1440, 1920**; heights 844, 1024, 900, 1080;
- themes **light, dark**; locales **EN, RU**;
- states `normal`, `deleted`, `archived`;
- file names `<state>-<width>-<theme>-<lang>.png`.

`measurements.json` records row counts, lifecycle tags, card links, document
overflow, the active HTML theme classes and the computed body/surface colors
for every capture. Summary: 48 captures, **0 horizontal overflow**, normal rows
keep 2 card links, deleted rows keep 0 card links, and archived rows show the
archived tag with 2 safe `?card=` links. Dark captures report `dark` and the
dark token background; light captures report `light` and the light token
background.

Theme verification: `verify-themes.py` compares every dark PNG with its light
counterpart (all 24 pairs are byte-distinct) and prints the measured classes,
background colors and link/tag counts.

The three console entries are the expected anonymous `POST /auth/refresh` 401
on the login screen before each state is signed in; they are not page errors.

## Evidence

| Claim | Evidence |
| --- | --- |
| Normal mention/assignment/approval rows and card links are unchanged | `normal-1440-light-en.png`, `normal-390-dark-ru.png`; `measurements.json` normal rows have `cardLinks: 2` |
| Deleted-card legacy rows render the tag and no link | `deleted-1440-light-en.png`, `deleted-390-dark-ru.png`; `cardDeleted: 3`, `cardLinks: 0` |
| Archived board rows render the tag and open the read-only board | `archived-1440-light-en.png`, `archived-390-dark-ru.png`; `boardArchived: 2`, `cardLinks: 2`, hint reads “Open board” |
| EN/RU and light/dark use the shared tokens and localized tags | all `*-light-en`, `*-dark-ru` captures; `measurements.json` body colors `#f4f5f6` vs `#0b1220`; all 24 dark/light pairs byte-distinct |
| No horizontal overflow at any width | every `docOverflow: 0` in `measurements.json` |
| Counts stay consistent with rows | `normal` All 2 / Mentions 1 / Approvals 1; `deleted` All 3 / Mentions 2 / Approvals 1; `archived` All 1 |

## Reproduce

```bash
# 1. visual database (disposable)
docker exec janosik-postgres createdb -U janosik janosik_inbox11
cd backend && DATABASE_URL=postgresql://janosik:janosik@localhost:5433/janosik_inbox11 \
  npx prisma migrate deploy

# 2. backend on :3100 and Vite on :5179 (UI_API_PROXY=http://localhost:3100)
#    see backend/.env.local; Mailpit on :1025 enables account creation
cd backend && setsid -f node dist/main.js
cd ui && UI_API_PROXY=http://localhost:3100 npm run dev -- --port 5179

# 3. seed + capture
DATABASE_URL=postgresql://janosik:janosik@localhost:5433/janosik_inbox11 \
EVIDENCE_API=http://localhost:3100/api/v1 \
EVIDENCE_UI=http://localhost:5179 \
node design/inbox-11/evidence.mjs
```

The script creates one account per state with `X-Forwarded-For` separated
throttle buckets, fixes up account/board/card data through the public API, then
captures with Playwright using the real login cookie. `seed.json` is the
non-secret seed trace (emails, board ids, row ids).

## Residuals

- A legacy row whose `data.cardId` is absent or corrupt cannot be tied to a
  card for cleanup; it renders `Card deleted` and remains until the normal
  attention retention sweep. No dead navigation is produced.
- An already delivered e-mail cannot be recalled; the cleanup removes queued
  `NotificationMail` rows and the in-app row. The same limitation already
  applies to a deleted mention comment.
- Archived boards are read-only in the product. The inbox link uses the
  explicit `?card=<live-card>` (or `?archived=1` for a multi-card batch) route
  so the archived board stays open instead of being redirected home; a
  genuinely missing card still renders the non-navigable `Card deleted` state.
- Restoring a card or board does not recreate notifications. This is the
  documented contract, mirrored from the existing deleted-comment behavior.
