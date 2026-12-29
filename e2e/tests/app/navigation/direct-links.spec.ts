import { randomUUID } from "node:crypto";

import { test, expect } from "@/fixtures/navigation.js";
import { createExtraBoard } from "@/helpers/boards.js";
import { expectToast } from "@/helpers/data.js";
import { cardDialog, cardTitle, openCard } from "@/helpers/history.js";
import { boardLink } from "@/helpers/navigation.js";

test("opens the requested board from a direct link with several boards", async ({
  page,
  board,
  navigation,
}) => {
  const columnId = await board.column("Direct link");
  await board.card(columnId, "Requested board card");
  await createExtraBoard(board.api, `Newest board ${randomUUID()}`);

  await navigation.signInAt(page, navigation.boardUrl);

  await expect(page).toHaveURL(new RegExp(`/board/${board.id}$`));
  await expect(page.getByRole("heading", { name: board.title })).toBeVisible();
  await expect(cardTitle(page, "Requested board card")).toBeVisible();
});

test("opens a card direct link after signing in", async ({
  page,
  board,
  navigation,
}) => {
  const columnId = await board.column("Todo");
  const cardId = await board.card(columnId, "Shared card");

  await navigation.signInAt(page, navigation.cardUrl(cardId));

  const dialog = cardDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Shared card",
  );
  await expect(page).toHaveURL(
    new RegExp(`/board/${board.id}\\?card=${cardId}$`),
  );
});

test("resolves a lowercase short link after signing in and keeps the board filters", async ({
  page,
  board,
  navigation,
}) => {
  const column = await board.column("Todo");
  const cardId = await board.card(column, "Card for a short link");
  const response = await board.api.get(
    `/api/v1/boards/${board.id}/cards/${cardId}`,
  );
  expect(response.ok()).toBe(true);
  const {
    card: { issueKey },
  } = (await response.json()) as {
    card: { issueKey: string };
  };
  const url = new URL(navigation.boardUrl);
  url.searchParams.set("cardKey", issueKey.toLowerCase());
  url.searchParams.set("f.q", "short link");

  await navigation.signInAt(page, url.href);
  await expect(
    cardDialog(page).getByRole("textbox", { name: "Title" }),
  ).toHaveValue("Card for a short link");
  await expect
    .poll(() => new URL(page.url()).searchParams.get("card"))
    .toBe(cardId);
  expect(new URL(page.url()).searchParams.get("f.q")).toBe("short link");

  await page.reload();
  await expect(cardDialog(page)).toBeVisible();
});

test("keeps the card dialog open after a reload", async ({
  page,
  board,
  navigation,
}) => {
  const columnId = await board.column("Todo");
  const cardId = await board.card(columnId, "Reload card");
  await board.open(page);
  await page.goto(navigation.cardUrl(cardId));
  await expect(cardDialog(page)).toBeVisible();

  await page.reload();

  const dialog = cardDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Reload card",
  );
  await expect(page).toHaveURL(
    new RegExp(`/board/${board.id}\\?card=${cardId}$`),
  );
});

test("closes the card dialog with browser Back and reopens it with Forward", async ({
  page,
  board,
}) => {
  const columnId = await board.column("Todo");
  const cardId = await board.card(columnId, "History card");
  await board.open(page);
  await cardTitle(page, "History card").click();
  await expect(cardDialog(page)).toBeVisible();
  await expect(page).toHaveURL(
    new RegExp(`/board/${board.id}\\?card=${cardId}$`),
  );

  await page.goBack();
  await expect(cardDialog(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/board/${board.id}$`));

  await page.goForward();
  await expect(cardDialog(page)).toBeVisible();
  await expect(page).toHaveURL(
    new RegExp(`/board/${board.id}\\?card=${cardId}$`),
  );
});

test("keeps recovery on a card link that no longer resolves", async ({
  page,
  board,
  navigation,
}) => {
  await board.open(page);

  const missingId = randomUUID();
  await page.goto(navigation.cardUrl(missingId));

  const recovery = page.getByTestId("card-panel-empty");
  await expect(recovery.getByText("Card not found")).toBeVisible();
  await expect(page).toHaveURL(
    new RegExp(`/board/${board.id}\\?card=${missingId}$`),
  );
  await recovery.getByRole("button", { name: "Back to board" }).click();
  await expect(cardDialog(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/board/${board.id}$`));
});

test("keeps history navigation available while retrying a card read on mobile", async ({
  page,
  board,
  navigation,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await board.open(page);

  const missingId = randomUUID();
  const url = new URL(navigation.cardUrl(missingId));
  const commentId = randomUUID();
  url.searchParams.set("commentHistory", commentId);
  let attempts = 0;
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    `**/api/v1/boards/${board.id}/cards/${missingId}`,
    async (route) => {
      if (++attempts <= 2) {
        await route.fulfill({
          status: 503,
          json: { message: "private details" },
        });
        return;
      }
      await pending;
      await route.fulfill({ status: 404, json: { code: "not_found" } });
    },
  );

  try {
    await page.goto(url.href);
    const panel = page.getByTestId("nested-link-recovery");
    await expect(panel.getByText("Could not load this card")).toBeVisible();
    await expect(panel.getByText("private details")).toHaveCount(0);
    await panel.getByRole("button", { name: "Retry" }).click();
    await expect(panel.getByText("Loading card details…")).toBeVisible();
    await expect(panel.getByRole("button", { name: "Back" })).toBeVisible();
    await expect(page).toHaveURL(url.href);
    await panel.getByRole("button", { name: "Close" }).click();
    url.searchParams.delete("commentHistory");
    url.searchParams.set("comment", commentId);
    await expect(page).toHaveURL(url.href);
    await expect(panel).toBeHidden();
  } finally {
    release();
  }
});

test("refuses a prototype property as a card id", async ({
  page,
  board,
  navigation,
}) => {
  // A non-empty label catalog makes the prototype lookup crash before the
  // safe own-property card lookup in CardDialog.
  await board.label("Bug", "red");
  await board.open(page);

  await page.goto(`${navigation.boardUrl}?card=constructor`);

  await expect(
    page.getByTestId("card-panel-empty").getByText("Card not found"),
  ).toBeVisible();
  await expect(page).toHaveURL(
    new RegExp(`/board/${board.id}\\?card=constructor$`),
  );
});

test("does not open a prototype property from an archived board", async ({
  page,
  board,
  navigation,
}) => {
  const archived = await createExtraBoard(
    board.api,
    `Archived board ${randomUUID()}`,
  );
  await archived.command({ type: "ARCHIVE_BOARD" });

  await navigation.signInAt(page, `${boardLink(archived.id)}?card=constructor`);

  await expect(page).toHaveURL(new RegExp(`/board/${board.id}$`));
  await expect(cardDialog(page)).toBeHidden();
});

test("keeps direct links on the archived board and its card", async ({
  page,
  board,
  navigation,
}) => {
  const archived = await createExtraBoard(
    board.api,
    `Archived board ${randomUUID()}`,
  );
  const column = await archived.column("Archived work");
  const cardId = await archived.card(column, "Read-only task");
  await archived.command({ type: "ARCHIVE_BOARD" });

  const link = boardLink(archived.id);
  await navigation.signInAt(page, link);

  await expect(page).toHaveURL(new RegExp(`/board/${archived.id}$`));
  await expect(
    page.getByRole("heading", { name: archived.title }),
  ).toBeVisible();
  await expect(
    page.getByText("This board is archived and read-only."),
  ).toBeVisible();
  await page.goto(`${link}?card=${cardId}`);
  await expect(page).toHaveURL(
    new RegExp(`/board/${archived.id}\\?card=${cardId}$`),
  );
  await expect(cardDialog(page)).toBeVisible();
});

test("keeps a dead archived-card deep link inert and explains the redirect", async ({
  page,
  board,
  navigation,
}) => {
  const archived = await createExtraBoard(
    board.api,
    `Archived board ${randomUUID()}`,
  );
  await archived.command({ type: "ARCHIVE_BOARD" });
  const deadCard = randomUUID();

  await navigation.signInAt(page, `${boardLink(archived.id)}?card=${deadCard}`);

  await expect(page).toHaveURL(new RegExp(`/board/${board.id}$`));
  await expectToast(page, "Card not found");
  await expect(cardDialog(page)).toBeHidden();
  expect(new URL(page.url()).searchParams.get("card")).toBeNull();
});

test("shows a board not found page for an unknown direct link", async ({
  page,
  navigation,
}) => {
  const unknownId = randomUUID();

  await navigation.signInAt(page, boardLink(unknownId));

  await expect(
    page.getByRole("heading", { name: "Board not found" }),
  ).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/board/${unknownId}$`));
});

test("returns to a board from the not found page", async ({
  page,
  board,
  navigation,
}) => {
  await navigation.signInAt(page, boardLink(randomUUID()));

  await page.getByTestId("not-found-back").click();

  await expect(page).toHaveURL(new RegExp(`/board/${board.id}$`));
  await expect(page.getByRole("heading", { name: board.title })).toBeVisible();
});

test("opens a board card in a new tab with Ctrl+click", async ({
  page,
  board,
}) => {
  const columnId = await board.column("Todo");
  const cardId = await board.card(columnId, "New tab card");
  await board.open(page);

  const popupPromise = page.waitForEvent("popup");
  await cardTitle(page, "New tab card").click({ modifiers: ["Control"] });
  const popup = await popupPromise;

  await expect(popup).toHaveURL(
    new RegExp(`/board/${board.id}\\?card=${cardId}$`),
  );
  await expect(cardDialog(popup)).toBeVisible();
  await expect(cardDialog(page)).toBeHidden();
  await popup.close();
});

test("opens a table row in a new tab with Ctrl+click", async ({
  page,
  board,
}) => {
  const columnId = await board.column("Todo");
  const cardId = await board.card(columnId, "Table new tab card");
  await board.open(page);
  await page
    .getByRole("group", { name: "View", exact: true })
    .getByRole("button", { name: "Table" })
    .click();

  const row = page
    .getByTestId("table-row")
    .filter({ hasText: "Table new tab card" });
  const popupPromise = page.waitForEvent("popup");
  await row.getByText("Table new tab card", { exact: true }).click({
    modifiers: ["Control"],
  });
  const popup = await popupPromise;

  await expect(popup).toHaveURL(
    new RegExp(`/board/${board.id}\\?card=${cardId}$`),
  );
  await expect(cardDialog(popup)).toBeVisible();
  await expect(cardDialog(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/board/${board.id}$`));
  await popup.close();
});

test("opens a calendar chip in a new tab with Ctrl+click", async ({
  page,
  board,
}) => {
  const columnId = await board.column("Todo");
  const cardId = await board.card(columnId, "Calendar new tab card");
  await board.command({
    type: "SET_CARD_DUE_DATE",
    cardId,
    dueDate: Date.now(),
  });
  await board.open(page);
  await page
    .getByRole("group", { name: "View", exact: true })
    .getByRole("button", { name: "Calendar" })
    .click();

  const chip = page
    .getByTestId("calendar-chip")
    .filter({ hasText: "Calendar new tab card" });
  const popupPromise = page.waitForEvent("popup");
  await chip.click({ modifiers: ["Control"] });
  const popup = await popupPromise;

  await expect(popup).toHaveURL(
    new RegExp(`/board/${board.id}\\?card=${cardId}$`),
  );
  await expect(cardDialog(popup)).toBeVisible();
  await expect(cardDialog(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/board/${board.id}$`));
  await popup.close();
});

test("removes the card link when the dialog is closed", async ({
  page,
  board,
  navigation,
}) => {
  const columnId = await board.column("Todo");
  const cardId = await board.card(columnId, "Cleared link card");
  await board.open(page);
  await page.goto(navigation.cardUrl(cardId));
  await expect(cardDialog(page)).toBeVisible();

  await cardDialog(page)
    .getByRole("button", { name: "Close", exact: true })
    .first()
    .click();

  await expect(cardDialog(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/board/${board.id}$`));
  await page.reload();
  await expect(cardDialog(page)).toBeHidden();
});

test("keeps an open card read-only on remote archive and after reload", async ({
  page,
  board,
  navigation,
}) => {
  const column = await board.column("Todo");
  const id = await board.card(column, "Release notes");
  await createExtraBoard(board.api, "Next board");
  await navigation.signInAt(page, navigation.boardUrl);
  await openCard(page, "Release notes");
  await expect(page).toHaveURL(navigation.cardUrl(id));
  const title = cardDialog(page).getByRole("textbox", { name: "Title" });
  await expect(title).toBeEditable();

  await board.command({ type: "ARCHIVE_BOARD" });
  const notice = cardDialog(page).getByTestId("archived-board-notice");
  await expect(notice).toBeVisible({ timeout: 15_000 });
  await expect(title).toHaveAttribute("readonly", "");
  await expect(title).toHaveValue("Release notes");
  await expect(cardDialog(page).getByTestId("comment-input")).toHaveCount(0);
  await expect(page).toHaveURL(navigation.cardUrl(id));

  await page.reload();
  await expect(title).toHaveValue("Release notes");
  await expect(title).toHaveAttribute("readonly", "");
  await expect(notice).toBeVisible();
  await expect(page).toHaveURL(navigation.cardUrl(id));

  await notice.getByRole("button", { name: "Restore board" }).click();
  await expect(notice).toHaveCount(0);
  await expect(title).toBeEditable();
  await expect(page).toHaveURL(navigation.cardUrl(id));
});
