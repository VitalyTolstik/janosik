# Search, links and saved views

Suppose you need to review `JC-465` under `EP-18`. The card can change
title or column without losing its key. A duplicate receives a new key.

## Open the right item

- Use the search box above the columns to filter this board. Clear any
  active filters before concluding that a card is missing.
- Open **Search** in the header or press **Ctrl+K** (**⌘K** on Mac) to
  search across accessible boards. Enter the card key and check the board
  name in the results. On narrow screens, look in the board menu.
- To find an epic, open the list of epics in the first column. Check **Completed**
  as well as **Active**. [Learn how epics work](epics.md).

The short number alone can be ambiguous. A board administrator can check
the card prefix and an example under **Board settings → Card keys**.

## Send a link

Hover over the key on a tile or reach the copy button with the keyboard.
You can also open the card or epic and use the copy icon beside its key in
the panel header. On touch screens, the **…** menu offers **Copy link**.

| Target | Example path on a self-hosted instance |
| --- | --- |
| Card | `/app/board/demo?cardKey=JC-465` |
| Epic | `/app/board/demo?epicKey=EP-18` |

Here `demo` stands for a board ID. If the interface is served from the root,
the path omits `/app`. The parameters `?card=` and `?epic=` identify the item
by its internal ID. Copy the full URL from the app to preserve the right board
and host.

A link does not grant access. If a teammate cannot open it, check the
account, membership, archive and deletion state. To let someone outside the
board view content, review [public sharing](collaboration.md)
first. That link has a different audience.

## Save a recurring review

1. Set at least one filter. For example, show high-priority cards assigned to you.
2. Open **Saved views** beside the filters, choose **Save current view**,
   and give it a name such as “Morning review”.
3. Reapply the view later to the **current** board. If a label or member
   disappears, check the remaining criteria before using a bulk action.

You can save up to 20 views per board in this browser. They do not sync
to other browsers. A saved view remembers filters. To preserve the cards
themselves, use the [data controls](account.md).
