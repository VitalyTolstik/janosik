# JC-016 — Done sources stop blocking

## Behavior

A stored `blocks` row from A to B is active only while A is live (not
deleted, not archived) and A sits outside every Done column. Done is the
effective `workflowDoneColumnIds` set: configured ids that still name a live
column, or the board's last column when the setting is absent, empty or
invalid. Column titles, translations and case never participate.

The row itself is never deleted or rewritten. Moving A back out of Done
reactivates it, so B's badge and the ready/work query recover immediately.
Multiple blockers are independent: clearing one leaves B blocked until every
incoming active row is gone.

## Evidence

| File | What it shows |
| --- | --- |
| `01-blocked-badge.png` | B carries the red blocker badge while A is in Todo. |
| `02-badge-cleared-second-tab.png` | Tab 1 updates over SSE after tab 2 drags A to Done: badge gone, the link counter remains `1`. |
| `02b-second-tab-done.png` | The second tab after the same drag. |
| `03-badge-restored-undo.png` | Undo puts A back in Todo and the badge returns. |
| `04-badge-cleared-mcp-move.png` | An API/MCP-style `MOVE_CARD` command clears the badge in the open tab. |
| `backend-e2e.log` | Backend e2e: summary/detail flags, ready list before/after moves, two blockers, configured Done, fallback column order, archive/delete. |
| `mcp-summary.log` | MCP `janosik_get_board` summary projection with a Done source (`blocked: false`). |
| `mcp-server-tests.log` | Full MCP server suite after the change. |
| `shared-tests.log` | Shared reducer/projection tests. |
| `ui-unit-full.log` | Full UI Vitest run. |
| `ui-e2e.log` | Playwright run that produced the screenshots. |

Screenshots come from
`e2e/tests/app/workflow/blocked-done.spec.ts` with
`E2E_EVIDENCE_DIR=design/jc-016`; the capture is opt-in so normal CI runs do
not write into the repository.

## Commands run

```text
npm test -w shared
npm test -w ui -- --maxWorkers=2 --testTimeout=60000
npm test -w mcp
npm run test:unit -w backend
cd backend && npm run test:e2e -- test/blocked-done.e2e-spec.ts   # via jest
E2E_PORT=4450 E2E_MAIL_PORT=4950 \
  E2E_EVIDENCE_DIR=$PWD/design/jc-016 \
  bash e2e/run-docker.sh tests/app/workflow/blocked-done.spec.ts
npm run typecheck -w shared
npm run typecheck -w backend
npm run typecheck -w mcp
npm run build -w ui
npm run build:backend
npm run build:mcp
npm run lint
npm run format:check
npm run openapi:check
```

The ready-list assertions live in `backend/test/blocked-done.e2e-spec.ts`:
before a Done move the target is absent from `/boards/:id/ready`; after every
blocker reaches Done it is present, and it disappears again when one moves
back.

## Residual risks

- Summary cards that never loaded their source rows rely on one post-commit
  board-summary refetch; the badge updates after that round-trip (normally the
  same tick as the optimistic move for a loaded source).
- A one-column board has that column as the fallback Done column, so its
  sources do not block. This follows the documented fallback rule.
- The existing MCP Definition-of-Done gate still uses the same Done ids; this
  change does not alter transitions or the cycle check.
