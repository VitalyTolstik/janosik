import type { Page } from "@playwright/test";
import { test, expect } from "@/fixtures/collaboration.js";
import { expectStillAlive, markAlive } from "@/helpers/collaboration.js";
import { cardDialog, cardTitle, columnSection } from "@/helpers/history.js";
import { appUrl } from "@/helpers/urls.js";

test.describe.configure({ timeout: 60_000 });

function cardTile(page: Page, title: string) {
  return page.locator("article").filter({ has: cardTitle(page, title) });
}

test.describe("empty avatar touch target", () => {
  test.use({ hasTouch: true });

  test("keeps a 24px circle inside the larger tap target on a narrow board", async ({
    page,
    board,
  }) => {
    const column = await board.column("Todo");
    await board.card(column, "Unassigned card");
    await page.setViewportSize({ width: 1440, height: 900 });
    await board.open(page);

    const trigger = cardTile(page, "Unassigned card").getByTestId(
      "card-empty-assignee",
    );
    const circle = trigger.getByTestId("card-empty-assignee-circle");
    for (const [width, targetSize] of [
      [1440, 24],
      [1024, 24],
      [988, 44],
    ]) {
      await page.setViewportSize({ width, height: 900 });
      await expect
        .poll(async () => {
          const target = await trigger.boundingBox();
          const face = await circle.boundingBox();
          return [target?.width, target?.height, face?.width, face?.height];
        })
        .toEqual([targetSize, targetSize, 24, 24]);
    }

    await trigger.tap({ position: { x: 3, y: 22 } });
    await expect(page.getByTestId("card-assignee-input")).toBeVisible();
    await expect(cardDialog(page)).toHaveCount(0);
  });
});

test("an unassigned card assigns from the empty avatar, persists and syncs live", async ({
  page,
  context,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Unassigned card");
  await board.open(page);

  const second = await context.newPage();
  await second.goto(new URL(`board/${board.id}`, appUrl).href);
  await expect(columnSection(second, "Todo")).toBeVisible();
  await markAlive(second);

  const tile = cardTile(page, "Unassigned card");
  const emptyAvatar = tile.getByTestId("card-empty-assignee");
  await expect(emptyAvatar).toBeVisible();
  await expect(emptyAvatar).toHaveAccessibleName("Assignee: None");

  await emptyAvatar.click();
  // The picker, not the card dialog: the click must not run the tile's
  // open-card handler.
  await expect(page.getByTestId("card-assignee-input")).toBeVisible();
  await expect(cardDialog(page)).toHaveCount(0);

  const option = page.getByTestId(`card-assignee-option-${board.userId}`);
  await expect(option).toBeVisible();
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/boards/${board.id}/commands`) &&
      response.request().method() === "POST" &&
      (
        response.request().postDataJSON() as {
          action?: { type?: string; assigneeId?: string };
        }
      ).action?.type === "SET_CARD_ASSIGN",
  );
  await option.click();
  expect((await saved).ok()).toBeTruthy();

  // Optimistic replacement on the tile, still no dialog.
  await expect(tile.getByTestId("card-assignee")).toBeVisible();
  await expect(tile.getByTestId("card-empty-assignee")).toHaveCount(0);
  await expect(cardDialog(page)).toHaveCount(0);

  // The second tab gets the assignment over the live stream, without a
  // reload (the in-document marker must survive).
  const secondTile = cardTile(second, "Unassigned card");
  await expect(secondTile.getByTestId("card-assignee")).toBeVisible({
    timeout: 5_000,
  });
  await expect(secondTile.getByTestId("card-empty-assignee")).toHaveCount(0);
  await expectStillAlive(second);

  // Reloading the first tab reads the persisted assignment back.
  await page.reload();
  await expect(columnSection(page, "Todo")).toBeVisible();
  const reloaded = cardTile(page, "Unassigned card");
  await expect(reloaded.getByTestId("card-assignee")).toBeVisible();
  await expect(reloaded.getByTestId("card-empty-assignee")).toHaveCount(0);

  await second.close();
});

test("a VIEWER gets no empty assignee control on the board tile", async ({
  page,
  board,
  partner,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Viewer card");
  await partner.invite("VIEWER");
  await partner.accept();
  await partner.open(page);
  await partner.openBoard(page);
  await expect.poll(() => partner.role()).toBe("VIEWER");

  const tile = cardTile(page, "Viewer card");
  await expect(tile).toBeVisible();
  await expect(tile.getByTestId("card-empty-assignee")).toHaveCount(0);
});
