import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "@/fixtures/board.js";
import {
  cardDialog,
  cardTitle,
  closeCardDialog,
  columnSection,
  openCard,
  redo,
  undo,
} from "@/helpers/history.js";
import { dragCard } from "@/helpers/workflow.js";

test.describe.configure({ timeout: 60_000 });

function cardBlockedBadge(page: Page, title: string) {
  return page
    .locator("article")
    .filter({ has: cardTitle(page, title) })
    .getByTestId("card-blocked-badge");
}

/** Optional screenshot capture for the JC-016 evidence folder. */
async function evidence(page: Page, name: string): Promise<void> {
  const dir = process.env.E2E_EVIDENCE_DIR;
  if (!dir) return;
  await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}

test("a Done blocker clears the badge in every tab, and undo restores it", async ({
  page,
  context,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.column("Doing");
  const done = await board.column("Done");
  const blocker = await board.card(todo, "Blocker card");
  const blocked = await board.card(todo, "Blocked card");
  await board.command({
    type: "ADD_CARD_LINK",
    cardId: blocker,
    linkId: randomUUID(),
    targetCardId: blocked,
    linkType: "blocks",
  });

  await board.open(page);
  await expect(cardBlockedBadge(page, "Blocked card")).toBeVisible();
  await evidence(page, "01-blocked-badge");

  // A second tab moves the source through the real drag stream. The first
  // tab learns it from the command SSE and re-reads the summary facts.
  const second = await context.newPage();
  // Same browser context: the second tab reuses the first tab's session.
  await second.goto(page.url());
  await expect(
    second.getByRole("button", { name: "Switch board" }),
  ).toBeVisible();
  await expect(columnSection(second, "Todo")).toBeVisible();
  await dragCard(second, "Todo", "Blocker card", "Done");

  await expect(
    columnSection(second, "Done").getByTestId("card-title"),
  ).toHaveText("Blocker card");
  await expect(cardBlockedBadge(page, "Blocked card")).toHaveCount(0, {
    timeout: 15_000,
  });
  await evidence(page, "02-badge-cleared-second-tab");
  await evidence(second, "02b-second-tab-done");

  // Undo crosses the Done boundary the other way and must reactivate the
  // still-stored link.
  await undo(second);
  await expect(
    columnSection(second, "Todo")
      .getByTestId("card-title")
      .filter({ hasText: "Blocker card" }),
  ).toBeVisible();
  await expect(
    columnSection(second, "Done").getByTestId("card-title"),
  ).toHaveCount(0);
  await expect(cardBlockedBadge(page, "Blocked card")).toBeVisible({
    timeout: 15_000,
  });
  await evidence(page, "03-badge-restored-undo");

  // An MCP/API move is the same command path: no second browser tab needed.
  await board.command({
    type: "MOVE_CARD",
    cardId: blocker,
    fromColumnId: todo,
    fromIndex: 0,
    toColumnId: done,
    toIndex: 0,
  });
  await expect(cardBlockedBadge(page, "Blocked card")).toHaveCount(0, {
    timeout: 15_000,
  });
  await evidence(page, "04-badge-cleared-mcp-move");

  await second.close();
});

test("single-tab undo and redo recompute the badge", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.column("Doing");
  await board.column("Done");
  const blocker = await board.card(todo, "Single-tab blocker");
  const blocked = await board.card(todo, "Single-tab target");
  await board.command({
    type: "ADD_CARD_LINK",
    cardId: blocker,
    linkId: randomUUID(),
    targetCardId: blocked,
    linkType: "blocks",
  });

  await board.open(page);
  await dragCard(page, "Todo", "Single-tab blocker", "Done");
  await expect(cardBlockedBadge(page, "Single-tab target")).toHaveCount(0, {
    timeout: 15_000,
  });

  // The local undo is a deferred MOVE_CARD: the server answers before the
  // reducer applies it, so it needs its own summary refetch.
  await undo(page);
  await expect(cardBlockedBadge(page, "Single-tab target")).toBeVisible({
    timeout: 15_000,
  });
  await evidence(page, "05-single-tab-undo-restored");

  await redo(page);
  await expect(cardBlockedBadge(page, "Single-tab target")).toHaveCount(0, {
    timeout: 15_000,
  });
  await evidence(page, "06-single-tab-redo-cleared");
});

test("a detail-loaded target keeps its badge with a second blocker", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.column("Doing");
  const done = await board.column("Done");
  const first = await board.card(todo, "First blocker");
  const second = await board.card(todo, "Second blocker");
  const target = await board.card(todo, "Detail target");
  for (const [source, linkId] of [
    [first, randomUUID()],
    [second, randomUUID()],
  ] as const) {
    await board.command({
      type: "ADD_CARD_LINK",
      cardId: source,
      linkId,
      targetCardId: target,
      linkType: "blocks",
    });
  }

  await board.open(page);
  await openCard(page, "Detail target");
  const dialog = cardDialog(page);
  await expect(dialog.getByTestId("card-link-row")).toHaveCount(2);

  // The dialog has loaded B's reverse rows. Moving one blocker to Done must
  // leave the badge and both rows intact: the stale detail may not prove the
  // second blocker is gone, so the fresh server `blocked` fact wins.
  const firstSummary = page.waitForResponse(
    (response) =>
      response.url().includes(`/boards/${board.id}/summary`) &&
      response.request().method() === "GET",
  );
  await board.command({
    type: "MOVE_CARD",
    cardId: first,
    fromColumnId: todo,
    fromIndex: 0,
    toColumnId: done,
    toIndex: 0,
  });
  await firstSummary;
  await expect(cardBlockedBadge(page, "Detail target")).toHaveCount(1);
  await expect(dialog.getByTestId("card-link-row")).toHaveCount(2);
  await evidence(page, "07-target-detail-second-blocker");

  const secondSummary = page.waitForResponse(
    (response) =>
      response.url().includes(`/boards/${board.id}/summary`) &&
      response.request().method() === "GET",
  );
  await board.command({
    type: "MOVE_CARD",
    cardId: first,
    fromColumnId: done,
    fromIndex: 0,
    toColumnId: todo,
    toIndex: 0,
  });
  await secondSummary;
  await expect(cardBlockedBadge(page, "Detail target")).toHaveCount(1);
  await expect(dialog.getByTestId("card-link-row")).toHaveCount(2);

  await closeCardDialog(page);
  await expect(cardBlockedBadge(page, "Detail target")).toHaveCount(1);
  await evidence(page, "08-target-detail-closed");
});
