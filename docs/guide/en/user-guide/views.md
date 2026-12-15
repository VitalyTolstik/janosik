# Calendar, table and watch views

The view switcher above the board offers four ways to view the same cards.
Your last choice is remembered across sessions. The board view is covered in
[Boards, columns and cards](boards.md); this page covers the
other three.

## Calendar

The calendar places cards by their due date. Use the scale toggle to switch
between `Month` and `Week`, and the arrows to move through time. Cards with no
due date sit in the `Unscheduled` panel on the left.

![The calendar view: a month grid with cards on their due dates and an Unscheduled panel.](../../screens/board/en-calendar.webp)

- **Schedule a card**: drag it from the `Unscheduled` panel onto a day.
- **Reschedule a card**: drag its chip between days; the time of day is kept.
- **On a phone**: press and hold a chip until it lifts, then drag it to
  another day; holding near an edge scrolls the grid, and the `⋯` button on a
  day-panel row opens the card menu. A quick tap opens the card. The
  `Unscheduled` panel starts collapsed — tap its header to plan a card from
  there.
- **A day's panel**: click a day to open it — a small composer that creates a
  card due that day, plus the full list of that day's cards.
- **Quick menu**: right-click a card chip for the same quick menu as on the
  board (see [Card details and the quick menu](cards.md)).

## Table

The table lists every card in a flat, sortable sheet. Click a column header to
sort ascending, then descending, then back to board order.

![The table view: every card in one sortable sheet with inline editors.](../../screens/board/en-table.webp)

Inside the table you can:

- **rename** a card title by double-clicking the cell;
- **change the column** and **set the due date** inline;
- **edit labels** from the cell;
- **add a card** with the `+ Card` button;
- choose which columns to show with the `Columns` menu — priority, assignee,
  checklists, description, dates and activity;
- **on a phone**, press and hold a row until it lifts, then drop it on another
  row to move the card into that row's column (workflow and WIP rules apply).
  Holding near an edge scrolls the table, the `⋯` button opens the card menu,
  and the phone table keeps the title, column and due date while labels and
  optional columns are edited from the card dialog;
- **right-click a row** for the quick menu.

## Bulk actions

Board and table views support multi-select for ADMIN and MEMBER. Bulk selection
is unavailable to a VIEWER, on an archived board, and in the calendar/watch
views.

- Click **Select** next to the view switcher, then click cards to toggle them.
  The checkbox on a card or table row does the same, and Shift-click extends a
  range across columns. In the table the range follows the visible sort order,
  not the underlying board order. `X` selects the card under the `J`/`K`
  keyboard cursor; `Ctrl/⌘+A` turns Select mode on when needed and selects all
  visible cards.
- The bar at the bottom shows the count and the available actions: move to a
  column, add or remove a label, assign a member, archive or delete. Archive
  and delete ask for confirmation.
- One run changes at most **100** visible cards. A filter narrows the set;
  archived and deleted cards drop out of the selection automatically.
- Moves respect the board workflow, its definition-of-done conditions, WIP
  limits and the cards-per-column cap; labels respect the per-card label cap.
  If some cards are refused, the others still change and the bar lists every
  failed card with its reason in a scrollable summary.
- Commands are applied one card at a time, so undo also works one card at a
  time. `Cancel` stops a run after the current card and keeps the failed and
  never-processed cards selected. `✕` and `Escape` clear the selection and
  close the bar; a run that empties the selection (archive, delete) closes it
  automatically. A running batch keeps its progress bar and `Cancel` in
  Calendar and Watch too.

## Watch

The watch view is for **observing** a board — a swarm of agents at work, or a
busy team — without the wall of cards. It hides cards and editing controls,
showing a summary and a live activity feed.

[Download the video (MP4)](https://raw.githubusercontent.com/VitalyTolstik/janosik/main/docs/guide/media/feature-watch.mp4) · [Poster](../../media/feature-watch.jpg)

![The watch view: a large status, the columns and online roster on the left, and a live activity feed with from → to diffs.](../../screens/board/en-watch.webp)

- **Status** (top): total cards, the number of columns, and how many people (or
  agents) are online right now.
- **Columns** (left): each column's card count, with its WIP limit when set.
- **Online** (left): who is connected at this moment.
- **Live activity** (right): a newest-first feed of board activity — created and
  moved cards, edits with `from → to` diffs, labels, priorities, due dates,
  assignees, checklists and comments. New events arrive on their own; the page
  never reloads.
- Long values are shortened initially; `Show full values` reveals the saved
  values. The feed can only show values captured with the event.
- **Paging**: the feed pages with `‹ 1 2 3 ›`, and `Per page` sets 20, 50 or
  100 rows. The first page stays live; opening another page pauses the stream.

The watch view is deliberately plain — no animations, no hover effects, no
color beyond the diff markers — so it can stay open on a screen as a status
board.

Board members can review command and activity history in Watch, including
membership changes, comments and attachment events. Undo and redo appear
as the resulting commands. The feed omits bookkeeping updates and card edits
without a recorded change. Presence shows who is online at this moment.

Public link audits and administrative audit logs are separate from Watch.
If an event is labelled **Administrator**, check the administrative audit
to identify the person who issued the command.

Link views, automatic expiry and background file processing are not a complete
event history in Watch. When a board is deleted its feed is unavailable.
Archiving also closes the board view; its retained activity becomes visible
again when the board is restored, subject to the retention period.
Inline files in card descriptions follow the description edit and are not
separate upload or removal events in Watch. Board creation and final deletion
are not events that can be relied on in a surviving Watch feed.
Command and activity records are cleaned up after the configured retention
period (30 days by default); administrators can change that setting.

| Event | Source | Watch |
| --- | --- | --- |
| Board, column, card, label and checklist commands | Command log | Visible to board members, except bookkeeping touches and edits without a snapshot |
| Membership, comments and attachment uploads/deletions | Board activity | Visible to board members |
| Public link creation, editing, snapshot refresh, revocation and removal | Share audit | Separate from Watch |
| Administrative actions | Administrative audit; some also use board commands | Only resulting board commands appear in Watch |
| Presence, link views, automatic expiry and file processing | Current state or service-specific records | No complete event history in Watch |

The share audit records link creation, edits, snapshot refreshes, revocation
and deletion. Automatic expiry does not create an audit event.

## Agents

On a board, open **Agents** to see its requests, live sessions and runs.
Open **All agents** at `/app/agents` to review multiple boards. Use **Needs
attention** to find stale sessions and pending decisions that you can make.
Check [Agents](agents.md) for access rules and rollback.
To reuse filters in your everyday work, try [saved views](navigation.md).

## Card density

In the board view, the display menu next to the view switcher has a
`Simplify design` checkbox. It switches every card to a compact one-line tile —
title, label dots, a blocked marker, checklist progress, priority and the
assignee — while the rest stays one click away in the card dialog. The choice
is remembered per browser. It is handy when a board is mostly being watched,
and it keeps more cards on screen with far fewer elements.

![Compact cards: one-line tiles that keep the essentials.](../../screens/guide/card-density-en.png)

## Next

- [Card details and the quick menu](cards.md)
- [Collaboration, sharing and search](collaboration.md)
