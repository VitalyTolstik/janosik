import { test, expect } from "@/fixtures/board.js";
import { getBoard } from "@/helpers/boards.js";
import {
  openCard,
  cardTitleInput,
  closeCardDialog,
  cardTitle,
} from "@/helpers/history.js";

test("refreshes cached card details after missing an undo and redo", async ({
  page,
  board,
}) => {
  const col = await board.column("Todo");
  const cardId = await board.card(col, "Original");
  const stamp = (await getBoard(board.api, board.id)).cards[cardId].updatedAt;
  await board.command({
    type: "UPDATE_CARD",
    cardId,
    title: "Edited",
    at: stamp + 100,
  });
  await page.route(`**/boards/${board.id}/events*`, (route) => route.abort());
  await board.open(page);
  await openCard(page, "Edited");
  await expect(cardTitleInput(page)).toHaveValue("Edited");
  await closeCardDialog(page);
  await board.command({
    type: "UPDATE_CARD",
    cardId,
    title: "Original",
    inverse: true,
    cardUpdatedAt: stamp,
  });
  expect((await getBoard(board.api, board.id)).cards[cardId].updatedAt).toBe(
    stamp,
  );
  for (const name of ["Original", "Edited"]) {
    if (name === "Edited")
      await board.command({ type: "UPDATE_CARD", cardId, title: name });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(cardTitle(page, name)).toBeVisible();
    await openCard(page, name);
    await expect(cardTitleInput(page)).toHaveValue(name);
    await closeCardDialog(page);
  }
});
