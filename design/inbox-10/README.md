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
| Dispatch recheck | `NotificationDeliveryService.eligible()` rechecks the account, verification, and a still-pending/unexpired invitation; no preference gate. |
| Dedupe | `notificationMailId("invitation", boardMemberId, role, expiresAtISO)` — one durable outbox row per invitation identity. `createMany({ skipDuplicates: true })` makes retries/repeats idempotent. |
| Resend | A new invitation row, a changed role or a new VIEWER expiry is a new identity and sends a new letter; an identical repeat does not. Older pending identities for the same board/account are superseded. |
| Accept/decline | The decision transaction finishes any still-queued invitation letter (message/user/board cleared), so nothing arrives after the invitation stopped being actionable. |
| UI | No UI changes; `/inbox?tab=invitations` and the bell are untouched. |

## Evidence

| Claim | Evidence |
| --- | --- |
| Clean database gets the new enum value | `migrate-clean.log`, `migration-state.log` |
| Existing database upgrades in place | `migration-state.log` shows the migration applied after the pre-card migrations and the enum containing `invitation`; the local `janosik_test` DB was migrated from `origin/main` before this card. |
| EN and RU letters contain the right facts/link and no token | `letter-en.txt`, `letter-en.html`, `letter-ru.txt`, `letter-ru.html` (rendered from the built backend, `render-letters.cjs`) |
| Backend E2E: EN/RU, ignored preferences, unknown, unverified, repeat/retry, expiry resend, accept/decline, unchanged in-app feed | `backend-e2e.log` (`inbox-10-invitation-email.e2e-spec.ts`, 10 tests) |
| Full backend E2E regression | `backend-e2e-full.log` — 103 suites, 1354 passed, 1 skipped |
| No mention/attention/digest regression | `backend-e2e.log` includes the durable delivery suite; full unit run separately. |
| Mailpit: one letter, correct content/link, no duplicate after repeat/accept, unknown address gets none | `mailpit-playwright.log` (Playwright stack with Mailpit) |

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

- Backend: full `jest --selectProjects unit` — 130 suites / 1111 tests passed.
- Backend E2E: full `jest --selectProjects e2e` — 103 suites, 1354 passed,
  1 skipped (`backend-e2e-full.log`); focused invitation + delivery +
  invitations run — 3 suites, 26 passed, 1 skipped, where
  `inbox-10-invitation-email.e2e-spec.ts` has 10 tests.
- `npm run typecheck` (backend), `npm run lint` (backend), `npm run build`
  (backend), `npm run openapi:check` — passed.
- Prettier check on every changed TS/JS file — passed.
- Browser/Mailpit E2E — 3 tests passed on the isolated Compose stack
  (`mailpit-playwright.log`). The run exercises a real Mailpit inbox, the same
  `waitForMessage` helper as the rest of the suite, and confirms the letter
  content/link, one-letter dedupe after repeat/accept, and silence for an
  unknown address.

## Residual risks / notes

- **Unverified at invite time:** no letter is staged. If the account verifies
  later, the in-app invitation appears but the letter is not sent
  retroactively; a repeat invite of the same pending identity revives the
  letter (same dedupe id, still no duplicate after a successful send).
- **Dispatch race:** accept/decline and role/expiry supersede transactions
  cancel queued rows, but an SMTP send already holding the outbox row cannot
  be recalled. The worst case is a letter that was valid when its send
  started.
- **Deterministic identity:** reverting a pending invitation to a role/expiry
  that was already mailed before does not send a second letter for that same
  identity; the newer pending identity is cancelled.
- **Template editing:** the invitation letter uses the built-in EN/RU copy and
  is not exposed in the master-panel email-template editor (attention/digest
  overrides are unchanged).
- **Privacy:** the letter never carries the invite token, an acceptance URL or
  board content; the link is the signed-in invitation tab only.
