# Boards, columns and cards

A board is an ordered strip of columns, and each column holds an ordered list
of cards. The board title lives in the header, next to the board switcher.

![The board view.](../../screens/board/en-board.webp)

## Boards

### Create a board

For a blank board, enter a name and choose **Create empty board**.
To see real examples of columns and cards, select **Start with an example**.
Choose **Product launch**, **Sprint board**, **Personal tasks**, **Content
calendar**, **Hiring pipeline** or **Bug tracker**. Check the preview,
including columns, labels and checklists. Keep the suggested name or type
your own, then choose **Create board**. You can edit or remove the sample cards.

To work on a separate project later, open the board switcher and select
**New board**. Board names can be up to 100 characters long.

### Switch between boards

The switcher groups boards into `My boards` and `Shared with me` when both
exist. Each row shows a colored avatar, the board name and its card count.
Use the arrow keys and Enter, or just click a row. A board shared with you
carries a role icon: member (can edit) or viewer (view only).

### Rename a board

Click the board title in the header or focus it and press Enter. Type the
new name and press Enter to save. Escape cancels. A viewer cannot rename a board.

### Archive, restore and delete a board

In the switcher, hover over a board you administer and click the archive
icon. Confirm **Archive?** with the check mark. The board moves to **Archived**
at the bottom of the list. An administrator can restore or delete it there.

If you own a deleted board, you can get it back during the retention period.

1. Open **Board menu → Data & backups → Recently deleted**. If no board is open or you have view-only access to the current board, choose **My deleted boards** instead.
2. Find your board and select **Restore**. Items deleted with the board come back with it. Items you deleted earlier stay deleted.
3. If the board is still archived, open **Archived** in the board switcher and select **Restore board**.

## Columns

### Add a column

At the end of the column strip, click `Add column`, type a title and press
Enter. Escape cancels. The shortcut `C` opens the same control.

### Rename, reorder and duplicate

- **Rename**: double-click the column title, or use `Rename` in the column
  menu.
- **Reorder**: drag a column by its header grip and drop it in a new position.
- **Duplicate**: `Duplicate column` in the column menu places a copy next to
  the original, with all of its cards.

### The column menu

Open the menu with the `⋮` button in the column header. It holds `Rename`,
`Duplicate column`, `Sort cards` (`By creation date`, `By due date`,
`By title`), `WIP limit`, `Archive all cards` and `Delete column`.

![The column menu.](../../screens/guide/column-menu-en.png)

- **Sort cards** is a one-shot action: dragging a card afterwards returns the
  column to manual order.
- **Archive all cards** moves every card in the column to the archive, where
  you can restore it later.
- **Delete column** removes the column and its cards after a confirmation
  that names the column and the number of cards. An administrator can restore
  the column and its cards together during the retention period; they also
  appear in `Recently deleted` for a board member.

### WIP limits

A WIP limit caps how many cards a column accepts. Open `WIP limit` in the
column menu and enter a number. Leave it empty, or use `Remove limit`, to
clear it. When a limit is set, the column header shows `count/limit`, and the counter turns
yellow at the limit and red past it. Adds and moves into a full column are
blocked with a short message.

### Column appearance

In the board view, open the three-line **Board appearance** menu next to the
view switcher. It also contains card density and column style settings.
`Transparency` makes columns translucent over the board background, and `Blur`
frosts what shows through. Both apply live and are remembered.

### Column accents

Use the brush button in a column header to give that column a color or one of
the six gradient presets from the card-cover palette, or choose `No accent`
to clear it. The accent is board content: it survives reloads, is visible to
every participant, and can be undone.

The board-wide shape is chosen from **Column style** in that menu:
top rail, left rail, wash, title, glow, glass, header band, dot or signature.
The shape applies to every accent on the board and is stored on the board, so
all participants see the same style. The accent is decoration only — WIP
colors, drag state, focus rings and text keep their own meaning.

### Board workflow

A board administrator can set roles and field requirements under
**Board settings → Workflow**. Select a column or open the matrix to see
which moves are allowed. A rejected move leaves the card where it was.
See [Board workflow](workflow.md).

### Card keys

**Board settings → Card keys** is a read-only view for the board admin: the
current prefix (derived from the board title when it was created), a format
example and the stability rule. Keys look like `JC-001`; the prefix is reserved
for the life of the instance, so a deleted board's prefix is not reused. Keys
are shown to authorized members only — public live and snapshot links filter
them out. The prefix cannot be changed manually.

## Cards on the board

### Add a card

At the foot of each column, click `Card` to open the composer. Type a
title and press Enter to add the card; Shift+Enter inserts a new line. The
composer stays open so you can add several cards in a row, and the board's
labels are offered as chips you can attach before adding. Hovering between two
cards reveals an insert zone, so a card can be added at that exact position.

### The card face

The top row shows the [card key](navigation.md) and, if
assigned, the [epic key](epics.md). Hover over a key to
copy its link. The tile also summarizes labels, deadlines, dependencies,
checklist progress, priority and assignee depending on card density.
Click to open the card or right-click for the [quick menu](cards.md).

### Drag and drop

To drag a card with a mouse, hold it and move the pointer. On a touch screen,
press and hold the card first. You can also move cards with the keyboard. Drop a card
between two cards in the same column to reorder, or into another column to
move it. A drop into a full column is refused and the card returns to its
place. While a filter is active, dragging is disabled and the board says so.

### The keyboard cursor

Press `J` and `K` to move a highlight down and up through the visible cards,
`E` or Enter to open the highlighted card, `N` to add a card to the
highlighted column and `C` to add a column. Escape clears the cursor.

## Agent control and policy

Open **Agents** in the board header. Review requests, sessions and runs
available to your role. For the decision, pause and rollback controls see
[Agents](agents.md).

A board administrator configures destructive actions, approval triggers,
plan limits and the decision window in **Board settings → Agents & automation**.
The key owner can [pause or revoke a key](account.md).
Use the [guided review](agent-practice.md) to test those
settings on one card before delegating larger changes.

## Next

- [Board workflow](workflow.md)
- [Calendar, table and watch views](views.md)
- [Card details and the quick menu](cards.md)
