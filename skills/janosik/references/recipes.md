# Task recipes

Use actual board columns and available tools. These sequences are for task
execution; a simple edit or status report does not require the full lifecycle.

## Create a work card with a checklist

1. Open the agent session and read the board and its workflow. Use
   `janosik_create_card` with the actual `boardId` and `columnId`. Supply a
   unique `cardId` for retry and keep the returned ID.
2. Call `janosik_add_checklist` with `boardId`, `cardId`, a unique
   `checklistId` and a title such as `Implementation and verification`.
3. Call `janosik_add_checklist_item` with those IDs, a unique `itemId` and
   the text of each step. Items start open. A small fix may need one item:
   `Verify that the CSV opens with Cyrillic headers in Excel`.
4. Re-read using `janosik_get_card`. If a write failed or its result is
   uncertain, identify the missing items on the same card. Reuse the original
   IDs for identical retries. If you correct a rejected payload, use a fresh
   client ID for the missing item after checking it was not created. Report a
   partial result if still blocked.
5. After verifying a step, set `done: true` using
   `janosik_set_checklist_item_done` with `boardId`, `cardId`,
   `checklistId` and `itemId`.

## Execute a feature

1. Find the board, read its snapshot and target card, comments and activity.
   For unassigned work use `janosik_list_ready_cards` or `janosik_wait_for_work`,
   then read the candidate. Discovery does not reserve it.
   Follow [workflow.md](workflow.md) to reuse/create missing states and identify
   the reviewer; do not wait until closing to discover nobody can accept it.
2. Start the board session and set the current card in a heartbeat. Claim with
   `janosik_claim_card`, respecting existing assignments and leases.
   Self-assign only if appropriate and you know your real user id. The optional
   account/member tools need not be available for claiming.
3. Fill missing context and criteria, preserve existing useful content, add
   or reuse a built-in work checklist with meaningful items, verify the workflow
   conditions, move to the work column and comment pickup with
   `kind: "status"`.
4. Execute and verify meaningful steps, tick their checklist items and report
   progress or changed assumptions. Send heartbeats and renew the lease before expiry.
5. Post actual verification results with `kind: "evidence"`, then a
   `kind: "handoff"` naming the reviewer and checks. Move to Review and
   release your lease. Handle the assignee according to
   board convention. End the session when you finish your board work.
6. The designated reviewer accepts the identified revision and moves it to Done.
   They may explicitly delegate applying that accepted state to the executor.
   Otherwise the executor closes their own work only under explicit self-verification
   authorization. Without a reviewer, ask for the policy and leave it in Review
   while unresolved. The last-column MCP check does not verify the actual result.

## Review a card

1. Read the card, contract, comments and activity. Inspect the result independently
   where possible; an evidence comment's existence is not proof of correctness.
2. For a report-only review, return findings without modifying the board.
3. If asked to conduct the board review and update it, start a session and claim before changing
   task state, respecting another user's live claim and existing assignment.
4. On success, post what you verified and explicit acceptance of the current
   revision with `kind: "evidence"`, then move to Done as designated reviewer.
   Verify the final column. If this may be the last child, check whether the
   [epic can be completed](workflow.md#finish-or-reopen-the-epic).
5. On failure, post actionable findings and return the card to an allowed
   work state. If the return edge checks all items, add new open items after
   the move. See [returning a card](workflow.md#reviewer-accept-or-return).
   Release your lease at handoff.

## Report a defect

1. Record reproduction, expected/actual results, environment and evidence with
   `kind: "blocker"` when it prevents completing this task.
2. For an in-scope failure, move back to Bugs, In Progress (fixing now) or
   Backlog (needs scheduling) and record the open fix item. Use the same
   checklist order as for returning a review.
3. For an independent defect, create a separate card with reproduction, a
   built-in checklist and a contract. Link it once: `relates_to` for context, or source bug → target
   dependent card with `blocks` when it truly prevents completion. Do not create
   reciprocal blocking links. Comment on affected cards as useful.
4. Tick the fix item after verification; post fresh evidence before closing.

## Hand off a blocker

1. Post `kind: "blocker"`: what cannot proceed, what is needed, and who or what
   can resolve it. Link an actual dependency in the correct direction.
2. Use the existing Blocked column or label if appropriate. For the managed task
   workflow, create a missing Blocked state as described in
   [workflow.md](workflow.md), positioning it before Review/Done.
3. Release your lease when stopping. Do not clear someone else's assignment.
   If returning your task to an unassigned queue is intended, explicitly unassign
   it; otherwise it stays absent from ready-card discovery.
4. Once resolved, read current state, reclaim if executing, record resolution
   and resume in the appropriate work column.

## Report status

Read the board, cards, relevant comments and activity; use `janosik_search_cards`
to narrow the set. Distinguish completion, blockers and unverified claims.
Do not claim, assign, comment or move cards just to produce a report.

## Archive and restore

1. Read the targets and establish which content the cleanup request covers.
2. Use `janosik_archive_card`, `janosik_clear_column` to archive a column's cards,
   or `janosik_archive_board` to remove a board from active work.
3. Find archived cards with `janosik_get_board`, `include_archived: true`.
   They are board-wide even when `columnId` filters the active cards.
4. Use the corresponding unarchive tool and its schema for restoration options.
   Read the resulting board to verify placement. Use deletion when removal
   itself is intended, accounting for a column's contained cards.
