---
title: User guide
description: What Janosik is, the two run modes, and a tour of the screen.
---

Janosik is a Kanban board: ordered columns of cards you drag around to plan
work. This guide walks through every screen and control, from creating a board
to sharing a read-only link.

![The board view: four columns of cards with labels, due dates, priorities and assignee avatars.](/screens/board.png)

## Two ways to run the app

- **Server mode** — boards live in a database behind an account. It brings
  members and roles, realtime updates, comments, file attachments, public share
  links and personal API keys. This is what the app ships: sign in, and your
  boards load.
- **Local mode** — a no-backend mode where boards live in your browser. It is
  not part of the shipped build; only the **unit tests** run it. You still move
  data between instances with `Export JSON` and `Import JSON`.

There is no switch inside the app — the build decides. Everything below
describes the shipped (server) mode.

## The screen at a glance

### The header

The left side is about the board:

- the logo;
- the **board title** and its pencil — either opens the rename editor;
- the **board switcher** (the chevron) — your boards, a new board, and
  archived boards;
- the **bell** — your personal inbox: mentions, invitations, approval updates
  and system events, with the full page at `/inbox`;
- the **members** button — who is on the board and their roles;
- the **share** button — public read-only links (admins only).

The right side holds the tools:

- **Global search** — find cards and boards everywhere (Ctrl/Cmd+K);
- the **keyboard icon** — the shortcut cheat sheet;
- **undo / redo**;
- the **data menu** — export, import and the card archive;
- your **account** — profile, security, API keys and preferences.

### Above the columns

- The **search box** filters the cards on the current board; the `Filters`
  button opens faceted filters (due date, labels, priority, assignee, links,
  created).
- The **view switcher** picks how the board is drawn: `Board`, `Calendar`,
  `Table` or `Watch`.
- In the board view, the **display** menu next to the switcher sets the card
  size (`Simplify design`) and the **column appearance** (transparency and
  blur).

## Where to go next

- [Boards, columns and cards](boards/) — creating and managing boards and columns, adding and moving cards.
- [Board workflow](workflow/) — admins can allow only specific column transitions, with roles and card conditions.
- [Calendar, table and watch views](views/) — other ways to view the same cards,
  including the simplified watch view and compact card layout.
- [Card details and the quick menu](cards/) — everything inside a card and
  the right-click quick menu.
- [Collaboration, sharing and search](collaboration/) — members, realtime
  updates, public links, search, filters and shortcuts.
- [Account, keys and preferences](account/) — your profile, API keys,
  preferences, offline use and data export.
