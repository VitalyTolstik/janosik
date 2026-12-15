# Agents

Select **Agents** in the board header. On narrow screens look for the robot icon. The panel opens on the right for the current board.

To get started, [connect the MCP server](../mcp.md) to give the agent access to the board.
[Install the Janosik skill](../skill.md) to guide the agent through a task.
Check permissions and approval rules with the [agent launch checklist](../agent-launch.md).

## Where to go

| Task | Open |
| --- | --- |
| Review a proposed change | **Agents → Inbox**, available to admins of this board. |
| Check what an agent is working on or pause it | **Agents → Live**. |
| Inspect applied commands or reverse a change | **Agents → Runs**. |
| Change approval rules and limits | **Board settings → Agents & automation**. |
| Restrict or stop a key you own | **Account → API keys**. |

For multiple boards, open **All agents** (`/app/agents`). **Needs attention** collects pending requests from boards you administer and sessions with a stale heartbeat. Group **Sessions** by board or key. In **Runs**, filter by board, run kind, status, time, key or session.

If only some boards loaded, check the warning and retry before relying on the list. A stale heartbeat alone does not mean the agent has finished. When access is revoked, the affected board’s data disappears from the list.

## Review a request

Suppose an agent has checked the sign-in form and wants to move its card to Done.

1. Open the request. Check the board, key, session, card and destination column. Read the evidence on the card.
2. Expand the plan. Review every command, especially bulk changes, and check how much time remains.
3. Approve the exact plan or reject it with a reason. Ask for a new plan if the commands need to change.
4. Wait for the agent to apply the approved plan. Open **Runs** and check the result on the board.

Approving grants permission to apply that set of commands once. The agent still has to make the move. An expired request needs a new approval. A consumed approval cannot be reused. The requester can withdraw a pending request where permitted.

## Rollback and run recovery

Select a run by time and key. In this example the agent created two cards in one batch. **Commands** shows two `ADD_CARD` entries. **Rollback** shows whether it is still safe to reverse the batch.

[![An applied run with two card creation commands and an available rollback.](../../screens/guide/run-en.png)](../../screens/guide/run-en.png)

Check the actor, key name and both cards. Select the image to inspect the details. If the board may have changed, select **Preview again**.

### When there are no conflicts

Choose **Revert run**. Check the command count in the confirmation dialog. In this example both new cards will disappear from the board. You cannot select just one of them.

![The confirmation dialog says two commands will be reverted.](../../screens/guide/confirm-en.png)

Select **Roll back run** only if you intend to undo the entire batch. To keep one of the cards, cancel and make a targeted edit on the board.

![The original run now shows Already reverted with the time of the rollback.](../../screens/guide/reverted-en.png)

Check the banner on the original run and open the board. The history includes a separate record of the rollback. You cannot revert the original run twice.

### When someone has edited the card

In a different run the agent edited a card description. A teammate updated it later. The card version changed from `v2` to `v3`.

![The Review release notes card changed from v2 to v3 and rollback is blocked.](../../screens/guide/conflict-en.png)

Open the named card, compare the history and agree which changes to keep. **Preview again** repeats the check. It leaves the later edit in place. If the conflict persists, make a separate corrective edit. There is no force option. Missing or expired copies of the previous state can also block rollback.

## Pause work

- **One session.** A board admin can pause it with a reason. Work already in flight can finish and card claims stay in place. Ending a session releases its claims and is final.
- **The entire board.** Pause agents under **Live**. Reads, heartbeats and ending sessions remain available. Resuming one session does not lift a board pause.
- **Your key.** In [API key settings](account.md), stop one key, stop all your keys or revoke a key. A key pause also applies on other boards the key can access.

## Board policy

In **Board settings → Agents & automation**, a board admin can block destructive actions or require approval. Choose triggers for other actions separately. Limits range from 1 to 100 commands and 1 to 50 new cards per run. Copies count toward the card limit. Updates to existing cards do not. Approval requests expire after 5 to 1,440 minutes. A board admin makes the decision.

If another admin saved changes, load the current policy and compare it with your draft. When the same field changed on both sides, choose which value to keep before saving again.

## Permissions

| Action | Board admin | Member or viewer |
| --- | --- | --- |
| Inspect sessions, runs and rollback conflicts | Yes | Yes |
| Inspect saved before-states and apply a rollback | Yes | No |
| Decide requests and manage sessions or board policy | Yes | No |
| Manage personal keys | Yes | Yes |

Roles are specific to each board. An agent key is limited by the owner’s permissions and its own scope. It cannot approve a plan, read protected before-states or apply a rollback. A board admin signs in through the browser for those actions. See [agent practices](agent-practice.md).

## Link to a session or run

Choose **Copy run link**. Recipients need access to the same board. These examples use the self-hosted application path.

```text
/app/board/b1?agents=runs
/app/agents?section=sessions&board=b1&agent=t1
/app/agents?section=attention&board=b1&approval=a1
/app/agents?section=runs&board=b1&run=r1
```

Replace the example IDs with your own. The board panel accepts `agents=inbox`, `agents=live` and `agents=runs`. On the cross-board page, `approval` and `run` require `board`. Use `session` for session details. Links preserve search `q`, status `status`, time window `time` and grouping `group=board` or `group=token`. The `agent` filter takes precedence over `token`. The path `/app/agents/:tokenId` opens sessions for a key.

[Workflow rules for moving cards](workflow.md)
