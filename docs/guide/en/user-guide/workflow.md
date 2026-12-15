# Board workflow

A card’s column is its status. The workflow decides which column it may move
to next. Workflow rules are off by default. Board members with edit access can
move cards between any columns, subject to column limits.

A board **Admin** can edit the workflow. A platform owner or operator can also
open the editor in the master panel on behalf of the board owner. Janosik
records that change in the command log and the administrative audit log.

## Open the editor

On the board open **… → Board settings → Workflow**. Use **By column**
to review one source column or **Matrix** to compare paths. Wait for the
save indicator before leaving. For a read-only view, right-click a card and
choose **Workflow rules**.

## Turn control on

The `Control enabled` switch in the dialog header enables enforcement. While
it is off the rules are kept for later but every move is allowed.

An enabled workflow needs at least two columns and at least one active
transition. The editor refuses to save otherwise, and the API rejects the same
shape, so an enabled board can never be frozen by an all-disabled rule list.

## Rules by column

The board's columns form a horizontal rail. Each item shows the column's
accent, its card count and how many rules point at it. Selecting a column lists
one row per other column, in board order:

- **Forward / back** — whether the destination is later or earlier than the
  source.
- **Roles** — `ADMIN`, `MEMBER`, or both. Viewers never move cards. An empty
  role list is not allowed.
- **Conditions** — all selected conditions must hold:
  - an assignee is set;
  - a due date is set;
  - the description is not blank;
  - every checklist item is done (a card without checklists passes).
- **Allowed / not allowed** — a missing rule offers `Allow`; a disabled rule
  stays in the list (dashed) but does not let cards through.

Selecting a row opens the inspector on the right (or below on a tablet):

- **Reverse transition** — creates a mirror edge with the same roles and
  conditions. Without it, undoing that move is refused.
- **Transition is active** — temporarily disables one edge without deleting it.
- **Check a card** — evaluates the selected rule against one real card and
  shows the reason when the move is blocked.

Drag-to-reorder and keyboard sorting inside the same column are always
allowed: the diagonal is not a transition.

`Use template` and `Reset rules…` live in the compact `…` menu in the dialog
header. The template fills a chain of adjacent forward and reverse edges; edit
it afterwards. A column with no incoming or outgoing edges is marked as outside
the process in the editor.

## The full matrix

The `Matrix` tab shows the complete source × destination grid for auditing
coverage. Click a cell to allow or open a transition; a check means allowed, a
dash means disabled, a dot means no rule, and an amber marker means the rule
has conditions. The inspector stays available beside the matrix on desktop.

## Global transitions

A global transition (`From any column → column`) applies only when there is no
specific edge for the pair. A specific edge always wins, so a role-restricted
global "escalation" rule cannot bypass a stricter pair. Global transitions live
in one compact strip under the column list.

## Start and done semantics

Set the start and done columns below global transitions.

- **Start column** determines where the [MCP server](../mcp.md) looks for work
  with `janosik_list_ready_cards` and `janosik_wait_for_work`. It also sets the
  default destination when restoring a card. The first column is the default.
- **Done columns** determine when MCP checks the Definition of Done. Select
  one or more columns. If none are selected, the last column counts as Done.

You can create cards in any column that has space.

## Keyboard and mobile

- In the rail, `Tab` enters once; `←`/`→`, `Home` and `End` move between
  columns.
- In the rule list, `↑`/`↓` move between rows, `Space` toggles an existing rule,
  and `Enter` opens it in the inspector.
- In the matrix, the whole grid is one `Tab` stop; arrows move a focused cell,
  `Home`/`End` jump inside a row, and `Space`/`Enter` activate it.
- On a phone the dialog is full-screen, the rail scrolls horizontally with snap,
  and the inspector becomes an accordion under the list. The footer respects
  the safe area; saving, errors and the dirty state stay announced through
  `aria-live`.

`Esc` or the close button closes a clean dialog immediately. With unsaved
changes it asks for confirmation, and focus returns to the gear afterwards.
`prefers-reduced-motion` disables the rail and inspector transitions.

## What a blocked move looks like

A forbidden target stays visible but disabled: a dragged column is dimmed with
a lock and the reason; the card menu, card dialog and table column picker list
the target as disabled with the reason. Dropping anyway shows a toast with the
reason and the destinations that are still available, and the card stays in
its column.

The shared reducer and the API enforce the same rule. The API answers
`409 { "conflict": "workflow", ... }` with a machine code and the allowed
targets; an optimistic card is rolled back. `WIP` limits are checked after the
workflow, so a forbidden transition is never reported as "column full".

Archiving and deleting are not an escape hatch: restoring an archived card or
undoing a delete is a column change too. The card may return to the column it
came from; any other target must be an allowed transition, with the same role
and condition checks. The archive dialog disables forbidden targets with the
reason, and a direct API call gets the same `409 workflow` answer.

## Undo and changes to columns

- Saving the workflow is one undoable command; Ctrl/Cmd+Z restores the
  previous rules. If another admin changes the rules while your editor is
  open, the editor warns you; reload the current rules before saving.
- A stored config that cannot be read (corrupt data or an unsupported format) fails
  closed: every cross-column move is refused until an admin repairs it.
- Deleting a column does not rewrite the workflow: its rules become dormant
  and wake up if undo restores the column with the same id.
- A new column is not connected automatically; add its edges in the editor.
- Exporting a board saves the workflow, agent policy, epics and card assignments
  to epics when present. Exports use `schemaVersion: 4`. Import accepts formats
  1 through 4, remaps column IDs and skips transitions with a missing column.
- Public share links show the rules read-only and never accept a move.
