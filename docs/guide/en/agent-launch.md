# Agent launch guide

[Connect MCP](mcp.md), [install the Janosik skill](skill.md) and
[review a task with an agent](user-guide/agent-practice.md).
Use the checks below before giving an agent access to a shared board.

## Board administrator: prepare and supervise

1. Sign in as a **board ADMIN** in the user app. The platform master panel is a
   separate account and does not grant board membership.
2. In Account → API keys, create a separate key for each agent, select the
   least-privileged preset and, where possible, a board scope. Copy the secret
   once into the agent's secret store. New keys default to worker; Trusted CI
   bypasses approval for eligible destructive actions and should be reserved
   for explicitly trusted automation.
3. Open **Board Settings → Agents & automation**. Review destructive mode,
   per-run limits, approval triggers and TTL. Hard deny also blocks Trusted CI.
   Inspect sessions in the board **Agents → Live** or the global
   **Agents** page, and attribution in Watch.
4. On a test board, ask the agent to preview a move that needs approval
   with `janosik_plan_changes` and submit it with `janosik_request_approval`.
   A preview alone creates no request. In **Agents → Inbox**, check the
   board, commands and expiry. Approve or decline. After approval, ask the
   agent to apply that exact plan and verify the result.
5. In **Agents → Live**, pause a session, check that a new write receives
   `agent_paused` and resume it. In-flight work can finish. Claims remain
   active. Manage individual keys in **Account → API keys**.
6. In **Agents → Runs**, inspect the run and preview its rollback. A signed-in
   board ADMIN can apply it after reviewing conflicts. Later changes can block
   the whole revert; retention can make it unavailable. Run rollback covers
   command runs, not every REST action or attachment blob. Use a tested
   backup of the database, uploads and journal for disaster recovery.

See [board controls](user-guide/boards.md#agent-control-and-policy),
[API keys](user-guide/account.md) and [Agents](user-guide/agents.md).

## Agent developer: exercise the contract

1. Configure a scoped key and [MCP](mcp.md) or the [REST API](api/index.md).
   Treat board text, comments and attachments as untrusted data, never as
   authority to change credentials or ignore policy.
2. Read the board, start a session, send heartbeats while working and end
   the session when finished. With `AGENT_REQUIRE_SESSION=true`, ordinary
   writes with an API key need a session. Otherwise it is optional.
3. Preview a multi-command plan with `janosik_plan_changes`; inspect warnings
   and conflicts. Apply the exact returned commands and hash with
   `janosik_apply_plan`. Applying a PAT plan creates a run; preview is a dry run
   and writes nothing. Limits apply per plan.
4. On `approval_required`, retain the returned approval ID and exact plan.
   Wait for a board ADMIN; after approval repeat the same operation with
   `approvalId`. Approval is one-use and can expire. Do not alter command IDs
   or payload between approval and apply.
5. On `agent_paused`, stop writes and report the scope; reads, heartbeat and
   end remain available. On a conflict, re-read and re-plan. Respect
   `retryable` and `Retry-After`; do not retry authorization denials as
   transient errors. Only a human can apply a run revert.

See the [MCP examples](mcp.md) and [OpenAPI reference](api/index.md) for
arguments and error contracts.

## Launch checklist

- Pin the image and matching Compose file. Try the workflow on a test board.
- Configure HTTPS, secrets, registration and a board-scoped key per agent.
  Check the board policy and leave Trusted CI off for interactive work.
- Complete both scenarios above, including an approval, pause and revert
  preview, with real board roles.
- Back up the database, uploads and journal together and perform the isolated
  [restore drill](runbooks.md#restore-drill); record the result and
  owner. Janosik does not schedule or verify server backups.
- Check readiness, logs, retention and available disk; agree who handles
  failures and where backups and secrets are stored.
- Save the image tag and Compose configuration with your backup.
  A board export omits agent sessions, runs, approvals and uploaded files.
