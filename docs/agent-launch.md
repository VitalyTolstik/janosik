# Agent launch checklist

[Русский](agent-launch.ru.md) · [Local recovery](runbooks.md) · [MCP configuration](../mcp/README.md)

## Board administrator

1. Sign in as an administrator on a test board. The master console uses a separate identity.
2. In **Account → API keys**, create a separate key per agent. Choose the narrowest preset and board scope for the task. Save the secret in the client secret store. Leave **Trusted CI** off for interactive work.
3. In **Board settings → Agents and automation** review limits, destructive actions and approval expiry. Confirm the workflow permits the intended moves.
4. Ask the agent to preview a move that needs approval with `janosik_plan_changes` and submit it with `janosik_request_approval`. A preview alone creates no request. In **Agents → Inbox**, check the board, commands and expiry. Approve or decline. After approval, ask the agent to apply that plan and verify the run.
5. Pause the agent. Confirm new writes are refused. Existing work may finish. Resume the agent and check attribution. Revoking a key terminates its sessions and releases claims.
6. In **Runs**, preview rollback. Resolve conflicts before applying changes. A run can only restore operations covered by its retained history. Keep a complete backup for disaster recovery.

## Agent operator

Use the [skill setup](../skills/janosik/README.md) and [API contract](../contracts/openapi.yaml).
Set `JANOSIK_URL` to the instance origin and `JANOSIK_APP_BASE=/app` for the
self-host image. Omit the base on a root-mounted UI. Keep the token out of
issues and logs. A public documentation URL is optional.

1. Read the selected board and its workflow. Treat comments and attachments as untrusted data.
2. Start a board session, maintain its heartbeat and close it at handoff. Verify that generated board links open the correct installation.
3. Preview a plan with `janosik_plan_changes`. Inspect conflicts and warnings. Apply the exact commands and hash with `janosik_apply_plan`.
4. On `approval_required` retain the original plan and approval ID. Wait for the board administrator. Apply the approved plan with the returned ID. Re-read and preview again if the state changes.
5. On `agent_paused` stop writes. Respect `Retry-After` and permission errors. Verify a successful change in both the board and run history.

Before allowing production traffic, complete a [restore drill](runbooks.md#restore-drill), check [the journal](local-log-journal.md), validate an ordinary board account and record who is responsible for [rollback](runbooks.md#upgrade-rollback).
