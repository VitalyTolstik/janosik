# Console navigation and shortcuts

Use the master account at `/app/admin`. Press **Ctrl+K** or **⌘K** to find
a user, board or action. For an incident, open
[Settings → Observability → Logs](monitoring.md).
To check who changed a setting, open **Audit & activity**.

## Information architecture

| Section | Address | What you can find |
| --- | --- | --- |
| Overview | `/app/admin` | Dashboard |
| Users | `/app/admin/users` | User list, user detail |
| Boards | `/app/admin/boards` | Boards, Cards, Columns, Labels, Checklists, Card links |
| Moderation | `/app/admin/moderation` | Comments, Attachments |
| Audit & activity | `/app/admin/audit` | Audit trail, Command log, Activity |
| Communications | `/app/admin/communications` | Communications, Announcements, Public shares |
| Access & security | `/app/admin/access` | Sessions, API tokens, Masters (owner only) |
| Settings | `/app/admin/settings` | Operations, Email service, OAuth login, Security, Traffic & limits, Observability, Demo runner |

Manage approvals and runs from [Agents](../user-guide/agents.md) in the
board application. Board policies live under **Board settings → Agents & automation**.

Use the following routes to open a specific record.

- `/app/admin/users/:userId`
- `/app/admin/boards/:boardId` and `/app/admin/boards/:boardId/content`
- `/app/admin/boards/:boardId/workflow`
- `/app/admin/cards/:cardId`

Use the breadcrumbs to return to a section or tab. Bookmark a tab to open it directly. For example, `/app/admin/audit?tab=commands` opens the command log.

When you leave the workflow editor with unsaved changes, you can discard the draft or keep editing.

## Sign-in

Use a master account. If prompted for a second factor, enter the current
code from your authenticator. If the account is locked or your network is
outside the allowed range, contact the instance owner before retrying.

## Responsive shell

| Window width | Sidebar | How to use it |
| --- | --- | --- |
| 960 px and wider | 232 px with labels | Press `Ctrl/Cmd+B` to collapse or expand the sidebar. The browser remembers your choice |
| 640–959 px | 64 px with icons | Hover over an icon to see its section name |
| 639 px and narrower | 280 px slide-out menu | Use the top bar to open the menu. Choosing a section closes it |

On phones, responsive tables show rows as cards with labelled fields. To open a tab directly, choose it from **All 26 destinations**.

## Density

Use the top bar to select **Comfortable** (36 px rows) or **Compact** (30 px rows). The browser remembers this setting. It applies only to tables and preserves phone touch target sizes.

## Command palette

Press `Ctrl/Cmd+K` and type a user, board or card name. Search also finds comments, files and labels.

The palette opens all eight sections and your last five pages. You can also change the theme or density, open shortcut help or return to your boards.

Use `↑` and `↓` to select a result. Press `Enter` to open it or `Esc` to close the palette. Retry the search if it fails.
Letter shortcuts use physical key positions on Russian keyboard layouts.

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| `Ctrl/Cmd+K` | Open the command palette |
| `Ctrl/Cmd+B` | Collapse or expand the sidebar |
| `g` then `d` | Overview |
| `g` then `u` | Users |
| `g` then `b` | Boards |
| `g` then `m` | Moderation |
| `g` then `a` | Audit & activity |
| `g` then `c` | Communications |
| `g` then `s` | Access & security |
| `g` then `,` | Settings |
| `?` | Shortcut sheet |
| `Enter` | Open the highlighted row or result |
| `Esc` | Close a dialog, drawer or the palette |

The shortcut sheet is also available from the top bar.

## Tables and states

- Press `Tab` to focus a row, then `Enter` or `Space` to open it.
- Show 25, 50 or 100 rows per page. Select all applies to the current page.
- Rows stay visible during a refresh. Clear filters if nothing matches. Retry a request if loading fails.
- If an action requires owner rights (`403`), contact the instance owner.

## Filters

Choose status and period above the table. If the list supports other conditions, select **Filters**. The badge counts active additional conditions. On a phone the panel opens at the bottom of the screen.

- Scope, People and Properties show filters available for this list. Supported filters from a link appear above the table. If the server rejects a filter (`unsupported_filter`), remove it.
- Each selection shows the object's name, short ID and any parent board and column IDs. Archived, deleted and disabled objects carry a label. You can remove a filter for an unknown object.
- Bookmark the URL to restore the same filters and page. Changing a filter opens page one and clears the row selection.
- Changing boards clears the column, labels, label match and card. The command log keeps card and column filters, which refer to the moment the command ran. Switching tabs keeps only `boardId` where supported and `returnTo`.
- **Clear search and filters** keeps the page size. See [available filters and URL examples](monitoring.md#filters).

## Roles

Both owners and operators can moderate and archive items in bulk.
Only owners see **Access & security → Masters** and can reset user passwords, promote users, impersonate users, export user data and delete accounts. Operators can view settings that require an owner to edit.

[Back to the master console guide](index.md)
