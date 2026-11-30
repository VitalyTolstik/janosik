# JC-023 — boot skeleton evidence

Replaces the full-screen `app-boot-splash` ("Restoring session…") shown
during `POST /auth/refresh` with a layout-matched skeleton.

## What changed

- `AppGate` renders `AppBootSkeleton` while `status === "boot"`:
  - returning profile (localStorage session hint): app shell (header,
    toolbar, columns, cards);
  - first visit: neutral brand placeholder, then the sign-in screen.
- `AuthProvider` no longer treats every `refreshSession() === null` as
  anonymous. `ApiClient` records the failure cause:
  - `401/403` → login;
  - transport failure → offline state;
  - `5xx/429` → server-unavailable state;
  - 10 s boot deadline → timeout state.
  The late refresh answer still resolves the gate (200 → board, 401 → login).
- `BoardShellSkeleton` geometry was re-derived from the current shell: the
  phone header is two rows, the toolbar wraps into the same responsive rows,
  and column positions now match `getBoundingClientRect()` exactly.
- Session hint lifecycle: set on login/register/boot success, cleared on
  logout/401/session loss, kept on transport/5xx failure.

## Before / after

| | |
|---|---|
| ![before](before-splash-1440-light.png) | ![after](boot-app-1440-light.png) |
| old splash, 1440 light | boot skeleton, 1440 light |

![boot skeleton 1440 dark](boot-app-1440-dark.png)

![boot skeleton 390 dark](boot-app-390-dark.png)

![boot skeleton 768 light RU](boot-app-768-light-ru.png)

![neutral first visit 390 dark](boot-neutral-390-dark.png)

![offline state 390 dark RU](boot-offline-390-dark-ru.png)

![board after skeleton 1440 light](after-board-1440-light.png)

All screenshots: 390×844, 768×1024, 1440×900; light/dark; EN/RU. The other
matrix cells were captured locally with the same harness and are omitted here
to keep the folder small.

## Geometry (no layout shift)

Measured in Chromium against the real board at the same viewport. Skeleton and
board values are identical:

| Width | Header (real/skeleton) | Toolbar (real/skeleton) | First column Y (real/skeleton) |
|---|---|---|---|
| 390 | 105 / 105 px | 154 / 154 px | 287 / 287 px |
| 768 | 52 / 52 px | 106 / 106 px | 186 / 186 px |
| 1024 | 52 / 52 px | 37 / 37 px | 117 / 117 px |
| 1440 | 52 / 52 px | 37 / 37 px | 117 / 117 px |

## Timing

Local harness: static build + same-origin mock API, `POST /auth/refresh`
delayed 300 ms, board reads 250 ms, Chromium, fresh context per run, 10 runs.
Values are medians; navigation start is the time origin.

| Metric | Before (splash) | After (skeleton) | Delta |
|---|---|---|---|
| First placeholder visible | 106.5 ms (splash) | 110.9 ms (skeleton) | +4.4 ms (noise) |
| Board on screen / interactive | 1062.9 ms | 1089.3 ms | +26.4 ms (+2.5%) |
| Cumulative layout shift (CLS) | 0 | 0 | — |
| Horizontal overflow | none | none | — |

The +26 ms is the extra placeholder DOM/paint; boot-to-interactive is still
dominated by the two API round-trips. The session check itself is unchanged.

## Bundle

`size-limit` critical path, gzip:

| | Before (main 63102187) | After | Limit |
|---|---|---|---|
| Critical path | 281.31 kB | 282.22 kB | 300 kB |

Delta: **+0.91 kB (+0.32%)**, within budget.

## Accessibility / motion

- `axe-core` in real Chromium: 0 violations on the app skeleton, neutral
  skeleton and offline state at 390/768/1440 (light/EN and dark/RU sampled;
  full 12-cell matrix captured).
- Skeleton region: `aria-busy="true"`, one `role="status"` "Loading…", one
  sr-only `h1`, no focusable descendants, no focus capture.
- `prefers-reduced-motion: reduce`: skeleton shimmer and reveal animations
  report `animation: none` / `display: none`; layout is unchanged.
- Boot error: `role="alert"`, h1, retry button; AA contrast on the action
  button (`bg-action-primary`, 5.17:1 with white).

## Method

No Docker or backend was used for the checks. The harness served the built
`ui/dist` and answered `/api/v1/auth/*` + the board aggregate with delayed
static responses, then drove the result with Playwright. Unit/integration
coverage lives in:

- `ui/src/App.auth-boot.test.tsx`
- `ui/src/auth/AuthContext.boot.test.tsx`
- `ui/src/auth/session-hint.test.ts`
- `ui/src/components/auth/BootSkeleton.test.tsx`
- `ui/src/api/client.test.ts`
