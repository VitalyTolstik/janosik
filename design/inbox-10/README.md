# INBOX-10 — invitation email (v1.1): behaviour evidence

Scope: `NotificationMailKind.invitation`, the EN/RU transactional letter, its
eligibility and dedupe, and the accept/decline cancellation. The in-app
invitation feed and every UI surface are unchanged, so **screen review is N/A**
for this card.

## What changed

| Area | Change |
| --- | --- |
| Mail kind | `NotificationMailKind.invitation` added to the Prisma enum and to `backend/prisma/migrations/20261201130000_inbox_10_invitation_mail_kind/migration.sql` (`ALTER TYPE … ADD VALUE IF NOT EXISTS`). |
| Letter | `invitationEmail()` in `backend/src/mailer/templates.ts` renders EN/RU: board title, inviter, role, optional VIEWER expiry and `…/inbox?tab=invitations`. No invite token, no acceptance token, no board content. |
| Staging | `backend/src/invitations/invitation-mail.ts` writes the letter into `NotificationMail` in the same transaction as the pending `BoardMember` row. |
| Eligibility | Existing, verified, enabled account only. It does **not** read `notifyAttention`, `notifyMentions`, `notifyDigest`, or board membership. Unknown/unverified/disabled → no row and the same masked `201` (no enumeration). |
| Dispatch recheck | `NotificationDeliveryService.eligible()` rechecks the account, verification, and a still-pending/unexpired invitation; no preference gate. It also recomputes `invitationMailId(boardMemberId, role, expiresAt)` and skips a row whose identity no longer matches, so a role/expiry edit cannot send stale copy. |
| Dedupe | `notificationMailId("invitation", boardMemberId, role, expiresAtISO)` — one durable outbox row per invitation identity. `createMany({ skipDuplicates: true })` makes retries/repeats idempotent. |
| Resend | A new invitation row, a changed role or a new VIEWER expiry is a new identity and sends a new letter; an identical repeat does not. Older **pending** rows are deleted (not finished) so a superseded identity can be staged again (A → B → A before dispatch delivers one A letter). Already-sent rows stay as tombstones. |
| PATCH pending invitation | `updateMember()` re-stages the letter in the same transaction for role/expiry changes on `acceptedAt: null`, then wakes the dispatcher; accepted members stage nothing. |
| Accept/decline/remove | The decision transaction and an admin removal of a pending invitation delete still-queued letters, so nothing arrives after the invitation stopped being actionable and no recipient address is retained. |
| Rejected rows | Dispatch deletes an ineligible invitation row instead of finishing it, and a terminal SMTP failure (550/exhausted) also deletes the row. Only an actually accepted letter is a dedupe tombstone, so a later legitimate resend of the same identity can deliver. |
| UI | No UI changes; `/inbox?tab=invitations` and the bell are untouched. |

## Evidence

| Claim | Evidence |
| --- | --- |
| Clean database gets the new enum value | `migrate-clean.log`, `migration-state.log` |
| Existing database upgrades in place | `migration-state.log` shows the migration applied after the pre-card migrations and the enum containing `invitation`; the local `janosik_test` DB was migrated from `origin/main` before this card. |
| EN and RU letters contain the right facts/link and no token | `letter-en.txt`, `letter-en.html`, `letter-ru.txt`, `letter-ru.html` (rendered from the built backend, `render-letters.cjs`) |
| Backend E2E: EN/RU, ignored preferences, unknown, unverified, disabled, repeat/second pass, PATCH role/expiry, A → B → A, stale identity refused, accept/decline/remove, unchanged in-app feed | `backend-e2e.log` (`inbox-10-invitation-email.e2e-spec.ts`, 16 tests) |
| Transient SMTP 451 → retry → exactly one invitation letter | `backend-e2e.log` (`notification-delivery.e2e-spec.ts`, INBOX-10 test) |
| Terminal SMTP 550 → row deleted → resend → exactly one accepted letter | `backend-e2e.log` (`notification-delivery.e2e-spec.ts`, INBOX-10 terminal test) |
| Full backend E2E regression | `backend-e2e-full.log` — 102/103 suites passed; the only failure is the pre-existing `events.e2e` profile-SSE timing test, which passes in isolation (`events-rerun.log`, 26/26) |
| No mention/attention/digest regression | `backend-e2e.log` includes the durable delivery suite; full unit run separately. |
| Mailpit: one letter, safe link, link opens `/inbox?tab=invitations`, repeat/accept dedupe, PATCH role/expiry correction, unknown gets none | `mailpit-playwright.log` (Playwright stack with Mailpit) |

### Reproduce

```bash
# migration evidence (uses the local janosik-postgres container on :5433)
bash design/inbox-10/capture-migration.sh

# rendered letters from the built backend
npm run build -w backend
node design/inbox-10/render-letters.cjs

# backend E2E
cd backend
npm run test:e2e -- --runInBand \
  test/inbox-10-invitation-email.e2e-spec.ts \
  test/notification-delivery.e2e-spec.ts \
  test/invitations.e2e-spec.ts

# Mailpit / browser E2E (isolated Compose stack)
cd e2e
E2E_PORT=4391 E2E_MAIL_PORT=4891 \
  bash run-docker.sh tests/app/collaboration/invitation-email.spec.ts
```

## Automated checks

- Backend: full `jest --selectProjects unit` — 130 suites / 1114 tests passed.
- Backend E2E: focused invitation + delivery + invitations run — 3 suites,
  34 passed, 1 skipped, where `inbox-10-invitation-email.e2e-spec.ts` has
  16 tests. Full run: 102/103 suites passed (`backend-e2e-full.log`); the only
  failure was the `events.e2e` profile-SSE timing test, which passed in
  isolation (`events-rerun.log`, 26/26).
- `npm run typecheck` (backend), `npm run lint` (backend), `npm run build`
  (backend), `npm run openapi:check` — passed.
- Prettier check on every changed TS/JS file — passed.
- Browser/Mailpit E2E — 7 tests passed on the isolated Compose stack
  (`mailpit-playwright.log`). The run exercises a real Mailpit inbox, the same
  `waitForMessage` helper as the rest of the suite, follows the letter link into
  `/inbox?tab=invitations`, patches a pending role and expiry, checks the RU
  letter, and confirms one-letter dedupe after repeat/accept plus silence for an
  unknown address.

## Residual risks / notes

- **Unverified at invite time:** no letter is staged. If the account verifies
  later, the in-app invitation appears but the letter is not sent
  retroactively; a repeat invite of the same pending identity revives the
  letter (same dedupe id, still no duplicate after a successful send).
- **Dispatch race:** accept/decline and role/expiry supersede transactions
  delete queued rows, but an SMTP send already holding the outbox row cannot
  be recalled. The worst case is a letter that was valid when its send
  started.
- **Deterministic identity:** reverting a pending invitation to a role/expiry
  that was already **sent** before does not send a second letter for that same
  identity; the newer pending identity is cancelled. Reverting **before**
  dispatch does send one letter for the restored identity.
- **Retention-bounded dedupe:** `NotificationMail` tombstones are removed by
  the maintenance retention sweep. After that, a later re-stage of the same
  `(boardMemberId, role, expiresAt)` identity can send again; the invitation
  itself is usually long resolved by then, but this is not a permanent
  idempotency record.
- **Terminal SMTP failures are retryable by resend:** a 5xx/exhausted attempt
  deletes the invitation outbox row (only an accepted letter tombstones), so a
  later resend of the same identity is allowed. The failure remains in the
  server log; it is not an in-app event.
- **Migration rollback is not a plain image downgrade:** an unfinished
  `NotificationMail` row with `kind = 'invitation'` (SMTP down, retry backoff,
  rollback right after an invite) cannot be deserialized by the old Prisma
  client. `NotificationDeliveryService.reconcile()` then fails on every 5 s
  pass, stopping **all** notification mail. A rolling overlap with old replicas
  has the same failure mode. Before starting an older image: stop every app
  instance, delete all invitation rows (or restore the pre-upgrade backup),
  verify zero remain, then start the old image:

  ```sql
  DELETE FROM "NotificationMail" WHERE kind = 'invitation';
  SELECT count(*) FROM "NotificationMail" WHERE kind = 'invitation'; -- 0
  ```

  The extra enum label can then stay; PostgreSQL cannot drop one enum value in
  place, and removing it needs a maintenance window that recreates the type.
- **Template editing:** the invitation letter uses the built-in EN/RU copy and
  is not exposed in the master-panel email-template editor (attention/digest
  overrides are unchanged).
- **Privacy:** the letter never carries the invite token, an acceptance URL or
  board content; the link is the signed-in invitation tab only.
