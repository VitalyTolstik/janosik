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
  - `5xx/408/429` → server-unavailable state;
  - 10 s boot deadline → timeout state.
  The late refresh answer still resolves the gate (200 → board, 401 → login).
- `BoardShellSkeleton` geometry was re-derived from the current shell:
  - phone header is two rows (105 px); `sm+` is
    `calc(52px + env(safe-area-inset-top))` with the same safe-area padding;
  - the toolbar uses the real localized control widths, so its 154/106/36.8 px
    (EN) and 76.8 px two-row (RU at 1024) layouts wrap exactly like the board;
  - column header is 64 px below `lg`, 44 px at `lg+`; the 12 px list lead-in
    (4 px list padding + 8 px insert zone) puts the first card on the real Y.
- Session hint lifecycle: set on login/register/boot success, cleared on
  logout/401/session loss, kept on transport/5xx failure.

## Before / after

| | |
|---|---|
| ![before](before-splash-1440-light.png) | ![after](boot-app-1440-light-en.png) |
| old splash, 1440 light | boot skeleton, 1440 light |

## Full matrix

All cells are 390×844, 768×1024, 1024×768 and 1440×900; light/dark; EN/RU.
Each pair is skeleton → the same viewport after the board loads.

| Width | Theme | EN skeleton / board | RU skeleton / board |
|---|---|---|---|
| 390 | light | [skeleton](boot-app-390-light-en.png) / [board](board-390-light-en.png) | [skeleton](boot-app-390-light-ru.png) / [board](board-390-light-ru.png) |
| 390 | dark | [skeleton](boot-app-390-dark-en.png) / [board](board-390-dark-en.png) | [skeleton](boot-app-390-dark-ru.png) / [board](board-390-dark-ru.png) |
| 768 | light | [skeleton](boot-app-768-light-en.png) / [board](board-768-light-en.png) | [skeleton](boot-app-768-light-ru.png) / [board](board-768-light-ru.png) |
| 768 | dark | [skeleton](boot-app-768-dark-en.png) / [board](board-768-dark-en.png) | [skeleton](boot-app-768-dark-ru.png) / [board](board-768-dark-ru.png) |
| 1024 | light | [skeleton](boot-app-1024-light-en.png) / [board](board-1024-light-en.png) | [skeleton](boot-app-1024-light-ru.png) / [board](board-1024-light-ru.png) |
| 1024 | dark | [skeleton](boot-app-1024-dark-en.png) / [board](board-1024-dark-en.png) | [skeleton](boot-app-1024-dark-ru.png) / [board](board-1024-dark-ru.png) |
| 1440 | light | [skeleton](boot-app-1440-light-en.png) / [board](board-1440-light-en.png) | [skeleton](boot-app-1440-light-ru.png) / [board](board-1440-light-ru.png) |
| 1440 | dark | [skeleton](boot-app-1440-dark-en.png) / [board](board-1440-dark-en.png) | [skeleton](boot-app-1440-dark-ru.png) / [board](board-1440-dark-ru.png) |

Extra states:

- [neutral first visit, 390 dark](boot-neutral-390-dark-en.png)
- [neutral first visit, 1440 light RU](boot-neutral-1440-light-ru.png)
- [offline boot, 390 dark RU](boot-offline-390-dark-ru.png)
- [offline boot, 1024 light EN](boot-offline-1024-light-en.png)
- [reduced motion, 390](boot-app-390-reduce-motion.png)
- [reduced motion, 1440](boot-app-1440-reduce-motion.png)

## Geometry (no layout shift)

Measured in Chromium with `getBoundingClientRect()` against the real board in
the same viewport. Skeleton and board values are identical in all 16 cells:

| Width | Header | Toolbar | Column header | First column Y | First card Y |
|---|---|---|---|---|---|
| 390 | 105 | 154 | 64 | 287 | 364 |
| 768 | 52 | 106 | 64 | 186 | 263 |
| 1024 EN | 52 | 36.8 | 44 | 116.8 | 173.8 |
| 1024 RU | 52 | 76.8 (two rows) | 44 | 156.8 | 213.8 |
| 1440 EN/RU | 52 | 36.8 | 44 | 116.8 | 173.8 |

Values in px.

## Timing

Local harness: static build + same-origin mock API, `POST /auth/refresh`
delayed 300 ms, board reads 250 ms, Chromium, fresh context per run, 10 runs.
Values are medians; navigation start is the time origin.

| Metric | Before (splash) | After (skeleton) | Delta |
|---|---|---|---|
| First placeholder visible | 95.4 ms (splash) | 98.9 ms (skeleton) | +3.5 ms (noise) |
| Board on screen / interactive | 1039.6 ms | 1062.1 ms | +22.5 ms (+2.2%) |
| Cumulative layout shift (CLS) | 0 | 0 | — |
| Horizontal overflow | none | none | — |

The +22 ms is the extra placeholder DOM/paint; boot-to-interactive is still
dominated by the two API round-trips. The session check itself is unchanged.

## Bundle

`size-limit` critical path, gzip:

| | Before (main 660c80c0) | After | Limit |
|---|---|---|---|
| Critical path | 285.38 kB | 286.49 kB | 300 kB |

Delta: **+1.11 kB (+0.39%)**, within budget.

## Accessibility / motion

- `axe-core` in real Chromium: 0 violations on the app skeleton at 390/768/
  1024/1440 in light/EN and dark/RU, and on the offline state at 390/dark/RU
  and 1024/light/EN.
- Skeleton region: `aria-busy="true"`, one `role="status"` "Loading…" with
  `aria-busy="false"` so the announcement is not withheld, one sr-only `h1`
  "Loading your workspace", no focusable descendants, no focus capture.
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
- `e2e/tests/app/a11y/boot-skeleton.spec.ts` (real-browser axe: skeleton and
  offline boot, light/dark)
- `e2e/tests/app/pwa/offline.spec.ts` and `service-worker.spec.ts` (offline
  reload expects the offline state + Retry, not the sign-in screen)
