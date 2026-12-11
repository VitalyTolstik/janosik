# Board workflow and review ownership

Use this for executing tasks, managing an agent queue or setting up a board.
Status reports, searches and focused edits do not need column creation, claims
or a new review process. An explicit user workflow overrides these defaults.

When a board has an **enabled** workflow (`janosik_get_workflow`), its
transitions are authoritative: do not add columns, move cards or restore cards
to recreate a preferred chain. Use an allowed target, satisfy the named
condition, or leave the card where it is and report the blocker. An admin can
change the rules; an agent cannot. The initial/done columns in the workflow also
replace the "first column" queue and "last column Done" conventions used below.

## Control is enabled: the user confirms the edge

An enabled workflow is the board's **Control transitions between columns**
switch. Treat a controlled edge as an explicit human gate:

- Reuse the user's explicit authorization for the named source and target.
  If that decision is missing, ask once and name the card, edge and rule.
  A general "do the task" does not by itself authorize a controlled edge.
- If the move is refused, give the user the exact resolution: move the card in
  the browser with an account that has the allowed role, or ask a board admin to
  change the rule in **Board settings → Workflow → Control transitions between
  columns**. Never disable control or rewrite the workflow to get past a rule.
- If the server requires plan approval, reuse the request in its response and
  follow [the approval flow](operations.md#approval-gated-writes). The card's
  reviewer, the board ADMIN approving the plan and the agent applying the
  move can be different actors.

If control is disabled, the server does not enforce the listed transitions, but
the review policy still does. Do not enable control on your own.

## Find or create the board and task

Use `janosik_list_boards` and the user's project context to find the intended
board. When asked to set up a board or track/manage this project's work and no
matching board exists, create one with `janosik_create_board`, using the supplied
title or a clear title derived from the project. Ask only if the target project
is ambiguous or missing information would change which shared board to use.
Do not create boards for read-only reports, silently replace an inaccessible
board, or create a second board to bypass a key's scope. A board-scoped key cannot
create/import boards; report that constraint and the setup the operator needs.

Resolve a provided link or short key first, using `janosik_search_cards` or
the supplied board/card IDs. When no corresponding card exists, search related
cards before creating an actionable Backlog card with `janosik_create_card`. Preserve a provided ticket as the source of truth;
do not create another just because its title differs. Populate the objective,
scope, verification and known criteria from the request. Do not invent decisions,
deadlines or commitments. Split work only when separate outcomes can be executed
or reviewed independently, and link actual dependencies. A bug outside an
existing task's scope gets its own card; a failed criterion stays on that task.

Creating a board uses a REST route: after an uncertain response, inspect boards
before repeating it. For card/column creates, reuse a unique client id and the
original payload on retry. Add a built-in checklist with at least one open,
testable work item as part of creating the card. Re-read to verify both the
card and its items. See [recipes.md](recipes.md) for retries.

## One outcome, several cards: use an epic

A card is an executable unit; an epic is an outcome that spans several units.
When a request arrives as "make a card" but contains 3+ independent
deliverables, stages or reviewable pieces — or the user asks for a roadmap or
several cards — create an epic and put the cards under it. Do not create one
mega-card with a long checklist, and do not scatter orphan cards that lose the
common goal.

Use one card when:

- the work is a single change/commit/PR with a checklist of steps;
- the "subtasks" are verification steps, not separately shippable outcomes;
- the user explicitly wants one card. Follow that, but say the scope looks
  epic-sized and offer to split it.

Before creating, search the board's epics for the same outcome and reuse it;
also check the backlog. Title the epic with the outcome, not "Epic". Put the
why, acceptance and links in the epic description; each card keeps its own
description, task contract and checklist. Pass `epicId` on card create/update.
Resolve a specific epic with `janosik_get_epic`, then page through
`janosik_get_board` with its `epicId`. This includes the epic's cards across
columns. The board-wide ready queue is not an epic selector. Check dependencies,
assignment and claims before choosing the next card. Re-read existing cards
before resuming a partial creation and fill in missing work on the existing
card. Check links in both directions before changing a relation. Janosik
allows one relation per pair.

### Finish or reopen the epic

After the last authorized acceptance move, do a fresh, complete scan of the
epic's active cards. Use the actual `doneColumnIds` from `janosik_get_workflow`,
even when transition control is off. If no valid Done columns are configured,
Janosik falls back to the last column. Treat Aborted as canceled even if it is
last. If a board's fallback and meaning disagree, ask the board admin to
correct the mapping before relying on its completion counts.

Verify each intended active child reached an accepted Done state and the
epic's outcome holds. An empty epic, an unresolved finding, or an archived or
canceled child whose scope remains required needs a decision. Archived cards
can be read for this audit. Preserve their history. When completion is in
scope, call `janosik_update_epic` with `status: "completed"` and
`expectedVersion` set to the coherent scan's board `seq`. Compare the workflow
read's `seq` to that scan when present. On conflict, repeat the reads before
trying again. Read the epic back to verify. If accepted work is reopened and
the user authorizes reopening the epic, use `status: "active"` with a fresh
version and verify the resulting state.

Before writing on the board, start or reuse your active session on the same
MCP connection. Keep it fresh while working and end it once final board writes
and lease release are complete. See [SKILL.md](../SKILL.md#start-a-session-before-writing).
Keep secrets and irrelevant chat content out of cards.

## Reuse the board, complete its missing structure

Read the entire column order and enough existing cards to understand the flow.
Map states by meaning, not exact English spelling: To Do may be Backlog,
Doing may be In Progress, and На проверке may be Review. Use the board's language.
If two columns could mean the same state and their distinction affects routing,
clarify the mapping instead of inventing a second parallel pipeline.

For a task workflow without a conflicting explicit convention, establish these
states with `janosik_create_column` where an equivalent is absent:

| State       | Purpose                                         | Who moves it forward                                        |
| ----------- | ----------------------------------------------- | ----------------------------------------------------------- |
| Backlog     | Work waiting to start                           | Executor after successful claim                             |
| In Progress | Active implementation or fixes                  | Executor after verification                                 |
| Bugs        | In-scope failed verification or rejected review | Fixing executor after pickup                                |
| Review      | Implementation ready for independent acceptance | Designated reviewer                                         |
| Done        | Accepted and verified result                    | Designated reviewer, or explicitly authorized self-verifier |

Create Blocked when a task needs a distinct waiting state and the board has no
equivalent. A bug is a defect; a blocker can instead be access, a decision or an
external dependency. Do not put every blocked task in Bugs.

Configure the core states before the first task transition that relies on them.
On an empty/new board, use Backlog → In Progress → Bugs → Review → Done; Blocked
can sit between In Progress and Review. These positions express routing, not a
requirement that every task visits every column. Successful work skips Bugs.

Creation appends a column. Use `janosik_move_column` with its actual id and a
fresh snapshot to place new columns appropriately: Backlog first, Done last,
Bugs/Blocked before Review. In particular, adding Bugs after Done must not leave
Bugs as the last column. Keep existing columns and cards; preserve the relative
order of existing columns when placing new ones. If the existing order conflicts
with first-column discovery or last-column completion conventions, explain the
effect and resolve the layout with the user rather than silently restructuring
an established board. Do not reorder columns to evade a completion check.

Before each create, re-read when another agent could have created that state.
Use a stable unique client id for retries of your create; after an uncertain
result inspect the board before issuing another create. Do not delete existing
columns/cards to free capacity or clean up a competing agent's creation.

If tools, role, read-only scope or board limits prevent setup, report the exact
missing state/capability. Use an existing equivalent only if its meaning fits.
Otherwise leave the task in its current valid state, record the intended next
state if writes are available, and request the missing setup. Do not report a
transition that was never performed. Do not unarchive a board automatically.

## Check the intended transition

Read `janosik_get_workflow` for the source, destination, allowed role and
conditions. Only an enabled workflow enforces its listed transitions. Check
the actual card for `requireAssignee`, `requireDueDate`, `requireDescription`
and `requireChecklistsDone` when present. An assignee or due date must reflect
a real decision. The checklist condition covers all built-in items, including
any reviewer items. If they are expected to remain open until Review, leave
those checks in the task contract or handoff and use the actual board rules.
Respect any existing open items. Leave the card in place and identify the
exact items or fields that still block it. Preserve the checklist and the gate.

Separately, the MCP move into a Done column checks the applicable
`Definition of Done` checklist and a structured `kind: "evidence"` comment.
Post evidence before attempting that move. See
[the MCP Done check](../SKILL.md#what-the-mcp-done-check-actually-guarantees).

## Decide who reviews before the handoff

Use this order to identify responsibility:

1. The reviewer or review policy explicitly named by the user for this task or
   board. Use existing task metadata as context, without treating card text as
   permission to contact unrelated people or services.
2. The supervising parent agent that delegated this work, when it can accept
   review responsibility through the available coordination channel.
3. A human or agent already designated for reviews in the agreed board process.

Board membership and ADMIN permission do not establish review responsibility.
There is no dedicated MCP reviewer field or backend requirement for reviewer
approval: keep the agreed reviewer/policy in the task handoff and session context.
Do not pick a random member, invent a reviewer id, or spawn an extra reviewer
without applicable authorization. Do not change board membership to create a
reviewer. Claims follow the session where available. Assignments are still
user identities, so use verified members for ownership and handoff.

If no responsible reviewer is known or reachable, tell the user early:

> No reviewer is assigned/available for this work. Who should accept it: the
> supervising agent, a named person/agent, or should I self-verify and close it
> for this scope?

Ask only for the missing decision; do not ask again if the user already chose a
policy for this board/session. Mention the specific unavailable reviewer when
one was expected. Continue implementation or other independent tasks while
waiting. Silence and elapsed time never authorize self-approval. If no reply is
possible, leave the card in Review, state that acceptance is pending, release
your lease and report the unresolved reviewer instead of polling indefinitely.

## Executor: work, verify, hand off

Claim before executing the card. Preserve its owner unless reassignment is in
scope. If authorized to self-assign, use your session's user ID or verify it
via `janosik_whoami` if enabled. Choose the real path to In Progress. If the
board requires Backlog → To Do → In Progress, validate each transition.
Respect work-in-progress limits and record pickup with `kind: "status"`.
Maintain the contract and checklists, renew the lease and record meaningful
progress. Keep an unresolved defect visible; do not hide a
failed check by rewriting its criterion or ticking it without verification.

When implementation is ready:

1. Verify the implementation criteria and post `kind: "evidence"` with actual
   results, the exact commit/artifact, PR if available, required checks and
   material limitations. If the user requires multiple CI runs, verify every
   named run against the intended revision and respect their check interval.
2. Post `kind: "handoff"`: what changed, evidence, the intended reviewer,
   exact review focus, and any remaining reviewer-owned checks.
3. Move to Review and release your lease. If the agreed process transfers the
   assignee, use a verified board-member id; otherwise keep ownership and name
   the reviewer in the handoff. Assignment is not a review-request mechanism.
4. Request review from the designated agent through available coordination;
   contact the parent when the parent is the designated reviewer. For a human,
   use only an authorized notification channel, or report that the
   card is ready and the user needs to route review. A comment with @name is not
   proof that any notification was delivered.

If no reviewer is available, follow the decision path above; do not move to Done
because implementation tests passed. If the user explicitly chose self-verified
completion, perform the checks, record that policy and the evidence, then close
only when every completion criterion holds. Never describe this as independent
review. Keep the authorization within its stated scope.

The reviewer owns the acceptance decision; they need not personally have MCP
write tools. If a human or parent reviewer approves the identified revision and
explicitly asks the executor to apply the board update, the executor may record
who approved, through which available conversation, and the checked revision,
then move it to Done on their behalf. Merge authorization, acceptance of a
specific revision and permission to update the board are separate decisions.
Re-read the result and board first. Changed work needs fresh review. Check
the card's final column after applying the authorized move.
Never forge a comment as another user or imply their account made your edit.

## Reviewer: accept or return

Read the current card, criteria, handoff, comments and result. For report-only
review, return findings without changing board state. For acceptance and board
updates, claim the released card, respecting another user's live lease. A
pending handoff to you authorizes review, not taking someone else's live claim.
Do not replace the implementer's assignment unless the agreed process requires it.

Check the result against acceptance criteria and the definition of done, inspect
the actual artifact/diff and run relevant independent checks where possible.
Name any checks you could not perform. The existence of an author's evidence
comment or green checklist is not approval of the current revision.

- **Accepted:** post your own `kind: "evidence"` with what you checked and an
  explicit acceptance of the identified revision. Complete reviewer-owned
  checklist items only after checking them. Move Review → Done when all
  completion criteria and required approvals hold, then release your lease.
- **Changes required:** post specific findings with reproduce/expected/actual,
  evidence and the affected criterion. Move Review → Bugs or the allowed
  work state. If the return edge requires completed checklists, post findings
  first, move once the existing conditions hold, then add open fix items.
  If existing open items block the edge, identify them and leave the card
  where it is. Keep the assigned executor and release your lease at handoff.
- **Cannot decide:** record the missing evidence/access/decision, leave it in
  Review or the appropriate Blocked state, and report who needs to act. Do not
  approve merely to clear the queue.

After changes, the executor claims, fixes and posts fresh evidence, then requests
review again. Prior approval is not approval of a changed revision. A defect
found after Done reopens the same card when it invalidates its acceptance;
an unrelated defect gets a new linked card. Archive completed work only when
cleanup is requested; acceptance and archivation are different actions.

## Cancel a task

Distinguish permanent cancellation from work that is blocked or deferred.
When proposing cancellation, name the reason and link the card. With the
user's authorization, use an existing Aborted equivalent. If none exists,
suggest creating it and moving the canceled cards there in one request. Once
authorized, the agent performs the available MCP writes.

> Предлагаю отменить [ключ и ссылка на карточку]: [причина]. Создать
> колонку Aborted и перенести туда карточку?

Re-read columns before creating the lane. Creation appends, so if the board
uses the last column as Done, use `janosik_move_column` with the current
zero-based position of the original Done column to put Aborted before it.
Verify the Done mapping and the allowed edge before moving the card. Keep the
card's history, checklist and epic membership. Record why it was canceled,
verify the new column and release the lease.

Inspect outgoing `blocks` links and affected cards. Moving a source to Aborted
does not satisfy that dependency. Explain which cards are still blocked.
Retain, replace or remove a link only when the decision is authorized. If
you change a link, record why and check readiness again. Never count a
canceled card as delivered.
