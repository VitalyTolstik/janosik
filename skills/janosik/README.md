# Skill: `janosik`

A behaviour playbook for AI agents working a [Janosik](https://github.com/VitalyTolstik/janosik) board
through the [`@janosik/mcp`](https://github.com/VitalyTolstik/janosik/tree/main/mcp) MCP server. The MCP tools are the agent's
_hands_ on the board; this skill is its _manners_ — how to claim a card before
working it, when to comment, how to fill a card so it stands on its own, how the
columns flow, when a many-subtask request becomes an epic, and what to do when a
bug turns up (return the card with the evidence, keep the history).

It is plain markdown with a `SKILL.md` frontmatter, so any harness that speaks
Agent Skills can load it. It **references the MCP tools by name** and never
duplicates the API — install the MCP server first, then this skill.

## Install

The skill is a folder (`janosik/`) with a `SKILL.md` inside. Drop it into your
harness's skills directory — the name must stay `janosik`.

| Harness                          | Where to put `janosik/`                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Claude Code**                  | `~/.claude/skills/janosik/` (personal) or `.claude/skills/janosik/` (project)                                  |
| **opencode**                     | `~/.config/opencode/skills/janosik/` or `.opencode/skills/janosik/` (it also reads the `.claude/skills/` path) |
| **Any agent-compatible harness** | `~/.agents/skills/janosik/` or `.agents/skills/janosik/`                                                       |
| **Codex**                        | `~/.agents/skills/janosik/` (personal) or `.agents/skills/janosik/` (project)                                 |

For example, from a Janosik checkout:

```bash
# Claude Code (personal)
mkdir -p ~/.claude/skills && cp -r skills/janosik ~/.claude/skills/

# Codex (personal)
mkdir -p ~/.agents/skills && cp -r skills/janosik ~/.agents/skills/
```

In this repository the skill is already linked for local use at
`.claude/skills/janosik` → `../../skills/janosik` for clients that read that
directory. Install the entire folder in the appropriate directory for other
clients so relative references resolve.

## Prerequisite: the MCP server

Use the instance origin in `JANOSIK_URL`. The self-host image needs
`JANOSIK_APP_BASE=/app` for deep links. Omit it for a root-mounted UI.
The agent can use the MCP tools when public documentation is disabled.

The skill only tells the agent _how_ to behave; the agent still needs the tools.
For Codex, follow the [TOML setup](https://github.com/VitalyTolstik/janosik/blob/main/mcp/README.md#codex-and-opencode)
and forward `JANOSIK_TOKEN` from your environment. For Claude Desktop, use
the following JSON with your server address and private key. Use Node.js 24
and run `npm ci` and `npm run build:mcp` at the root of the same Janosik
revision as the server. Replace the path in `args` with the absolute path
to the built file on the machine running Claude Desktop.

For the 1.0.0 candidate, use the [local package instructions](https://github.com/VitalyTolstik/janosik/blob/main/mcp/README.md#quick-start)
until npm and the MCP Registry both list that version. Point `args` at the
installed `node_modules/@janosik/mcp/dist/index.js`, restart the client and
ask it to list boards. The 0.6.0 package lacks session reattachment and
own-log lookup. The v0.3.0 server image also lacks the log endpoint.
Use the matching application build for the complete tool set.

```json
{
  "mcpServers": {
    "janosik": {
      "command": "node",
      "args": ["/absolute/path/to/janosik/mcp/dist/index.js"],
      "env": {
        "JANOSIK_URL": "https://boards.example.com",
        "JANOSIK_APP_BASE": "/app",
        "JANOSIK_TOKEN": "jnk_…"
      }
    }
  }
}
```

Create the key in **Account → API keys** using a browser user session, then set
`JANOSIK_TOKEN` in the MCP host configuration. MCP reads it at startup and cannot
create or rotate keys. To rotate, create a replacement in the app, update the
host environment, restart MCP, verify access, then revoke the old key.

Use an independently scoped key where an agent needs different permissions.
API-key writes that emit activity carry an **Agent** badge. A read-only key
refuses writes, while MCP read-only mode registers only read tools. Claims use
a session identity when available. Assignments still belong to user accounts.

## First run

With Node.js 22 or newer and MCP configured, ask the agent to read the intended
board. If it can, setup is done. If it cannot, the skill distinguishes an
unavailable server, missing tool, invalid credential and restricted access.
The agent gives the operator the next step for the observed failure. See the
[connection checks and exact app paths](references/operations.md#first-contact).

If the board uses controlled transitions, authorize the named move when
needed. A plan approval uses the board's **Agents → Inbox** and applies
to a specific plan. The agent observes the decision and applies it with the
original inputs.

## Files

- `SKILL.md` — the behaviour (read this; it is what a harness loads).
- `references/templates.md` — copy-paste card, comment and label templates.
- `references/recipes.md` — step-by-step, tool-by-tool recipes for the common
  lifecycles (complete a feature, fix a bug, run a review, report a blocker).
- `references/operations.md` — token setup, capabilities, board operations,
  files, access and public sharing.
- `references/workflow.md` — missing columns, executor/reviewer responsibilities,
  review requests, unavailable reviewers, acceptance and reopening.
