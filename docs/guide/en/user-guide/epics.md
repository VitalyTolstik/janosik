# Epics and subtasks

Use an epic when several cards contribute to one outcome. For example, a sign-up
release may need a form, a confirmation email and a mobile check. Each has a
different owner and a different review date. Keep the individual checks for
the form on its own [checklist](cards.md).

## Set up the group

1. Select **+ Epic** in the first column. If the button is missing, clear the filters and check that you have edit access. Name the outcome, add a description and,
   if useful, choose an owner, dates and the first subtask.
2. Open the epic and select **Add subtask** for each new piece of work.
   For an existing card, open its **Epic** field and pick the group.
3. Give each card an owner and an acceptance check. Add a link between
   cards when one actually blocks another. Membership alone implies no order.
4. Open **Subtasks** in the epic to review work by column. Select a child,
   then use the panel's back arrow to return. **×** closes the panel.

A subtask is a board card with its own key, column and history. It can belong
to one epic at a time. Moving the card to another column keeps the association.
Use the [short link](navigation.md) to share the whole epic or
just one card.

## Read the progress count

Progress counts active cards placed in the board's done columns.
Archived cards drop out of the total. Closing checklist items alone does
not change that count.

Suppose two cards are in Done and the mobile check is in Review. Progress is
**2 of 3**. Archive the check and the display becomes **2 of 2**. Before
signing off, check why the scope changed. If cards in Done seem to count as
open, check the [workflow](workflow.md). With no workflow,
the last column serves as Done, regardless of its name.

## Finish, reopen or remove

- **Complete epic** asks for confirmation even if some cards are open.
  Verify the outcome with the owner first. Completion leaves the cards in
  their columns. You can find the group under **Completed epics** in the first column.
- Choose **Reopen** from the epic menu to return the group to active work.
- **Delete…** removes the grouping. The cards stay in their columns and
  appear unassigned to an epic. Use Undo if you removed it by mistake.

An agent can [review the group through MCP](../mcp.md). Have it report any
open, blocked or cancelled items before it marks the epic complete.
