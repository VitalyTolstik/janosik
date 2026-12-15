# Review a task with an agent

To follow along, [connect the MCP server](../mcp.md) and
[install the Janosik skill](../skill.md).

Start on a test board with one card. This example uses `RW-001` in **Code review**
and an administrator who must approve a move into **Done**. Substitute a real
[card link](navigation.md) and your own column names.
In [Workflow](workflow.md), explicitly mark **Done** as a
completion column. In **Board settings → Agents & automation**, require approval
for moves to Done. Leave **Trusted CI** off for this exercise.

For the complete exercise, create a **Reviewer** key limited to this test board
with read-only mode off. If you started with an Observer key, configure the
client with this new key and restart the MCP server. An approval does not give
a Worker key permission to move a card into Done.

## Choose the smallest useful scope

The key owner's board role sets the ceiling. For example, a viewer with an
Admin key still cannot edit the board.

| Task | API key preset | What to check |
| --- | --- | --- |
| Summarize work | Observer | Restrict access to this board. |
| Update cards and report evidence | Worker | Owner needs edit access. Use a review column for handoff. |
| Move accepted work into Done | Reviewer | Check workflow conditions and approval policy. |
| Administer the board | Admin | The owner also needs board administrator rights for administrative actions. |

In **Account → API keys** create a separate expiring key for the agent.
Leave **Trusted CI** off. A read-only override blocks content writes even
with a broader preset. Give the credential to the client's secret store.

## Run one review

First ask for a read only.

> Open RW-001 on this board. Summarize the acceptance criteria, unchecked
> items, dependencies and allowed next steps. Leave the board unchanged.

Verify the title and key. To authorize work, give the agent access to the
project it must test and agree on a clear stopping point.

> Check valid sign-up and the invalid email error. Add the test results to
> RW-001. Tick only the checks you ran successfully. Stop at Code review.
> If either case fails, record the steps and keep the task open.

Look in **Agents → Live** for the session and current task. The skill
starts a session before writing, claims the card and sends heartbeats.
A claim tells other agents that work is in progress. A checklist records
what passed. Neither grants permission to finish the card.

## Check the decision and the result

1. Read the evidence on the card. If the check passes and the key permits
   it, ask the agent to preview moving just `RW-001` to Done and request
   approval where required.
2. As board administrator, open **Agents** and inspect the pending request.
   Compare the board, key, session, command, destination and expiry. Reject a
   request that includes unrelated work. If the request expired, recheck the plan.
3. After approval, the agent must still apply the approved plan. Verify the
   card's actual column and inspect **Runs**. A completed session alone
   does not establish that the move was applied.
4. If the change was wrong, open the run's rollback preview.
   [Review conflicts](agents.md) before reverting. If someone
   has changed the same data, agree on a targeted correction.

For a cancellation, record the reason and agree on a destination such as
**Aborted**. If the column is missing, confirm its creation and check which
columns count as Done before changing the workflow.

## When the agent gets stuck

| Symptom | Next step |
| --- | --- |
| `agent_paused` | Check the pause scope. Only a person can resume the session, board or key in the app. |
| `approval_required` | Reuse the pending request. Never create duplicates while waiting. |
| Connection lost after a write | Reattach the session with the same key. Read the card, claim and approval before retrying. |
| `board_changed` while listing cards | Discard partial pages and start a fresh read without a cursor. |

For a specific failed MCP call, enable **Read own diagnostic logs** only
if needed in the key editor. Enable `JANOSIK_MCP_TOOLSETS=default,account`
before reproducing the issue. Ask the agent to use `janosik_find_own_logs`
with the exact `requestId` from that connection. Follow `nextCursor` even
when a page is empty. A new connection cannot read the previous connection's
events. For those, ask the instance administrator to search the
[diagnostic journal](../admin/monitoring.md). Never paste a key or a full
request into a task comment.
