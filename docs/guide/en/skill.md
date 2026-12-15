# Janosik skill

The [MCP server](mcp.md) gives an agent tools to work on a board.
The `janosik` skill explains when and how to use them. For example, an agent
checks whether someone has claimed a card before starting work. Before
handoff, it records what it checked and where to see the result.

## Installation

1. [Connect MCP](mcp.md) in the same client as your agent. Ask it to read
   a card by its link. A read-only key is enough for this step. Installing
   the skill grants no extra permissions.
2. Open the [skill folder in the Janosik repository](https://github.com/VitalyTolstik/janosik/tree/main/skills/janosik).
   Copy the **entire** `skills/janosik` folder into the client's skills directory.
   If you need a local copy, use **Code → Download ZIP** on the
   [project homepage](https://github.com/VitalyTolstik/janosik) and extract the archive.
3. Check that `SKILL.md` is directly inside the directory listed below.
   Next to it, `references/` should contain `operations.md`, `recipes.md`,
   `templates.md` and `workflow.md`. Start a new chat in the client.

| Client | All your projects | One project |
| --- | --- | --- |
| Codex | `~/.agents/skills/janosik/` | `.agents/skills/janosik/` |
| Claude Code | `~/.claude/skills/janosik/` | `.claude/skills/janosik/` |
| opencode | `~/.config/opencode/skills/janosik/` | `.opencode/skills/janosik/` |

The `~` stands for your home directory. Project paths are relative to the project root.

### Example for Codex

Open a terminal in the Janosik source directory and run one of these examples.
If the destination already exists, the command prints its path and keeps your copy.

Linux, macOS or WSL

```bash
mkdir -p "$HOME/.agents/skills"
dest="$HOME/.agents/skills/janosik"
if [ -e "$dest" ] || [ -L "$dest" ]; then
  printf '%s\n' "$dest"
else
  cp -R skills/janosik "$dest"
fi
```

Windows PowerShell

```powershell
$skills = Join-Path $HOME '.agents\skills'
$dest = Join-Path $skills 'janosik'
if (Test-Path -LiteralPath $dest) {
    Write-Output $dest
} else {
    New-Item -ItemType Directory -Force -Path $skills | Out-Null
    Copy-Item -LiteralPath '.\skills\janosik' -Destination $dest -Recurse
}
```

## Test on one card

Open a card, click the copy icon next to its key, and paste the link into
the prompt. Keep your API key in the MCP configuration.

> Use the janosik skill and MCP to read the card at [paste link].
> Give me its key, column and unchecked items. Make no changes.

Compare the answer with the card. Reading it confirms the MCP connection.
To check that the client also loaded the skill, ask the agent to find the
epic template in `references/templates.md`.

## Hand off a task

For changes, use a key with write access. Pick a task on a test board and
tell the agent when to stop.

> Claim this card. Test the registration form against the checklist,
> report each result in a comment and move the card to review. If anything
> blocks you, explain why and give the next step. Wait for my decision.

Open **Agents → Live** to see which task the agent picked up.
Check the card for results. If the board requires approval,
[review the proposed change](user-guide/agent-practice.md).
If the agent applied a plan or returned a `runId`, open
[Agents → Runs](user-guide/agents.md) to inspect the commands.
For individual edits, check the card and its activity.

## Troubleshooting

- **Skill missing.** Look for `janosik/SKILL.md`. Check for an extra nested `janosik` folder and start a new chat.
- **No `janosik_*` tools.** Check the [MCP server setup](mcp.md) and the tool groups enabled in your client.
- **Reads work but changes fail.** Check the MCP mode, the key in **Account → API keys**, its owner's board role and the [workflow rules](user-guide/workflow.md).
