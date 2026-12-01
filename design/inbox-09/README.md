# INBOX-09 — personal SSE channel: behaviour evidence

Scope: `GET /users/me/events`, the `janosik:user:<userId>` Redis channel,
publish-after-commit from notifications/invitations, and the bell/inbox client
subscription with dedupe, reconnect refetch and the 30 s poll fallback.

**UI layout did not change.** The bell, `/inbox`, rows, tabs and badges are the
same surfaces as INBOX-03/04/05; this card only changes how they receive state.
The screen review therefore focuses on behaviour, not a new composition.

## What was exercised

Run against a disposable backend (`:3100`, PostgreSQL `janosik_inbox09`,
Redis `:6379`) and the Vite UI (`:5179`) with Playwright, two recipient tabs and
raw SSE readers.

| Scenario | Evidence |
| --- | --- |
| `notification.created` live in two tabs, no reload | `live-events.log`, `bell-live-1440.png`, `inbox-live-1440.png` |
| `notification.read` in one tab clears the other tab's badge | `live-events.log` (`unreadCount` frame), screenshots after read |
| `notification.read_all` carries authoritative counts | `live-events.log` |
| `invitation.created` / `invitation.resolved` live in both tabs | `live-events.log`, `bell-invitation-1440.png` |
| stream loss → reconnect → full snapshot refetch surfaces a missed row | `live-events.log` reconnect line |
| personal stream blocked (503) → 30 s poll still shows the row | `poll-fallback-1440.png`, `live-events.log` (measured 27.6 s after the write) |
| mobile bell after live frames | `bell-live-390.png` |

The raw frame log is the primary evidence: it shows the exact wire payloads
(`notification.created`, `notification.read`, `notification.read_all`,
`invitation.created`, `invitation.resolved`, `keepalive`) and the same frame
delivered to two independent recipient streams. The Playwright script also
checks that both browser tabs update without a reload, that the reconnect
refetch wins over waiting for the poll, and that the fallback poll is the only
path when `/users/me/events` is refused.

## Reproduce

```bash
# backend (disposable database already migrated)
cd backend
PORT=3100 REDIS_URL=redis://localhost:6379 node dist/main.js

# UI
cd ui
UI_API_PROXY=http://localhost:3100 npx vite --port 5179 --strictPort

# evidence (seeds the two accounts, writes screenshots + live-events.log)
node design/inbox-09/evidence.mjs
```

The script seeds `inbox09-owner@example.com` and
`inbox09-recipient@example.com` directly with a verified password hash so the
run does not depend on SMTP or registration flags. It clears unread rows first
so read/read-all assertions are unambiguous.

## Automated checks

- Backend: full `jest --selectProjects unit` (129 suites, 1093 tests) and
  full e2e (102 suites, 1344 passed / 1 skipped), including
  `test/user-events.e2e-spec.ts` (6 tests: 401/PAT 403, heartbeat, created +
  read + read_all, two tabs/no cross-user leak, invitation created/resolved +
  rolled-back invite, logout teardown).
- UI: full Vitest suite with two workers (262 files, 3058 tests, all passed),
  plus `tsc -b`, ESLint, Prettier, `vite build`, `size-limit` and the OpenAPI
  validator. The default high-parallel run on this machine showed unrelated
  lazy/touch timing flakes that passed individually and in the two-worker run.
- No Prisma schema or migration changes; `/users/me/events` is documented in
  `site/public/openapi.yaml`.
