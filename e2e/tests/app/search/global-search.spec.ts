import { test, expect } from "@/fixtures/board.js";
import {
  addChecklistItem,
  archiveBoard,
  archiveCard,
  createSearchBoard,
  globalSearchInput,
  globalSearchOption,
  globalSearchResults,
  globalSearchSection,
  openGlobalSearch,
  searchGlobally,
} from "@/helpers/search.js";
import { appUrl } from "@/helpers/urls.js";

test("opens from the header and focuses the input", async ({ page, board }) => {
  await board.open(page);

  await openGlobalSearch(page);

  await expect(globalSearchInput(page)).toBeFocused();
  await expect(globalSearchResults(page)).toContainText(
    "Type to search titles, descriptions, labels, checklists, comments and visible attachment file names across all boards.",
  );
});

test("search stays available on the not-found page", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Recoverable search card");
  await board.open(page);
  const missing = new URL("not-found-search", appUrl);
  await page.goto(missing.href);

  await expect(page.getByTestId("not-found-back")).toBeVisible();
  await openGlobalSearch(page);
  await expect(globalSearchInput(page)).toBeFocused();
  await searchGlobally(page, "Recoverable search card");
  await expect(
    globalSearchOption(page, "Recoverable search card"),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  await expect(page).toHaveURL(missing.href);
  await expect(page.getByTestId("global-search-trigger")).toBeFocused();
});

test("returns to the same focused card control after dismissing search", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Card beneath search");
  await board.open(page);
  await page.getByText("Card beneath search", { exact: true }).click();
  const card = page.getByTestId("card-dialog");
  const closeCard = card.getByRole("button", { name: "Close", exact: true });
  await closeCard.focus();
  await page.keyboard.press("Control+k");
  await expect(globalSearchInput(page)).toBeFocused();
  await expect(card).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(closeCard).toBeFocused();
  await page.goBack();
  await expect(card).toBeHidden();
});

test("keeps search open when a pending card deep link is missing", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Still searchable");
  await board.open(page);

  const missingId = "missing-under-search";
  const detail = `**/boards/${board.id}/cards/${missingId}`;
  let releaseMissing!: () => void;
  const pending = new Promise<void>((resolve) => {
    releaseMissing = resolve;
  });
  await page.route(detail, async (route) => {
    await pending;
    await route.fulfill({ status: 404, json: { message: "Card not found" } });
  });

  const requested = page.waitForRequest(detail);
  const url = new URL(page.url());
  url.searchParams.set("card", missingId);
  await page.goto(url.href);
  await requested;
  const missingResponse = page.waitForResponse(detail);
  try {
    await openGlobalSearch(page);
    await searchGlobally(page, "Still searchable");
  } finally {
    releaseMissing();
  }
  await (await missingResponse).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(globalSearchOption(page, "Still searchable")).toBeVisible();
  await expect(globalSearchInput(page)).toHaveValue("Still searchable");
  await page.keyboard.press("Escape");
  const recovery = page.getByTestId("card-panel-empty");
  await expect(recovery.getByText("Card not found")).toBeVisible();
  await expect(page).toHaveURL(url.href);
  await recovery.getByRole("button", { name: "Back to board" }).click();
  await expect(page).not.toHaveURL(/[?&]card=/);
});

test("preserves the archive filter until a search result opens", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  const archived = await board.card(todo, "Archived beneath search");
  await archiveCard(board, archived);
  await board.open(page);
  const openArchive = async () => {
    await page.getByTestId("board-menu-trigger").click();
    await page.getByTestId("board-menu-archive").click();
  };
  await openArchive();
  const archiveInput = page.getByTestId("archive-search");
  await archiveInput.fill("Archived beneath");

  await page.keyboard.press("Control+k");
  await expect(globalSearchInput(page)).toBeFocused();
  await expect(archiveInput).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(archiveInput).toHaveValue("Archived beneath");
  await expect(archiveInput).toBeFocused();

  await page.keyboard.press("Control+k");
  await searchGlobally(page, board.title);
  await globalSearchOption(page, board.title).click();
  await expect(globalSearchInput(page)).toBeHidden();
  await expect(archiveInput).toBeHidden();
  await openArchive();
  await expect(archiveInput).toHaveValue("");
  await page
    .getByTestId("archive-workspace-panel")
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await expect(archiveInput).toBeHidden();

  await openGlobalSearch(page);
  await openArchive();
  await expect(archiveInput).toBeVisible();
  await expect(globalSearchInput(page)).toBeHidden();
  await archiveInput.press("Escape");
  await expect(globalSearchInput(page)).toBeFocused();
});

test("toggles with Ctrl+K and leaves the board search untouched", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Board filtered card");
  await board.open(page);
  const boardSearch = page.locator('input[name="filter-search"]');
  await boardSearch.fill("Board filtered");

  await page.keyboard.press("Control+k");
  await expect(globalSearchInput(page)).toBeVisible();
  await expect(boardSearch).toHaveValue("Board filtered");

  await page.keyboard.press("Control+k");
  await expect(globalSearchInput(page)).toBeHidden();
  await expect(boardSearch).toHaveValue("Board filtered");
});

test("opens help immediately after Escape closes the palette", async ({
  page,
  board,
}) => {
  await board.open(page);
  await openGlobalSearch(page);
  await expect(globalSearchInput(page)).toBeVisible();

  // Do not wait for the exit animation: the first `?` must already work
  // while the closed dialog still contains its role-bearing listbox.
  await page.keyboard.press("Escape");
  await page.keyboard.press("?");
  await expect(page.getByTestId("shortcuts-table")).toBeVisible();
});

test("finds a card on another board with a breadcrumb and highlighted title", async ({
  page,
  board,
}) => {
  const other = await createSearchBoard(board.api, "Marketing board");
  const ideas = await other.column("Ideas");
  await other.card(ideas, "Landing redesign");
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "design");

  const hit = globalSearchOption(page, "Landing redesign");
  await expect(hit).toBeVisible();
  await expect(hit).toContainText("Marketing board › Ideas");
  await expect(hit.locator("mark")).toHaveText("design");
});

test("finds a card by description and highlights the snippet", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  const cardId = await board.card(todo, "Tidy up");
  await board.command({
    type: "UPDATE_CARD",
    cardId,
    description: "The hero mockups are ready for review",
  });
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "mockups");

  const hit = globalSearchOption(page, "Tidy up");
  await expect(hit).toBeVisible();
  await expect(hit).toContainText("The hero mockups are ready for review");
  await expect(hit.locator("mark")).toHaveText("mockups");
});

test("finds a card by label name and shows the label chip", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  const design = await board.label("Design", "blue");
  const cardId = await board.card(todo, "Landing page");
  await board.command({
    type: "SET_CARD_LABEL",
    cardId,
    labelId: design,
    on: true,
  });
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "design");

  const hit = globalSearchOption(page, "Landing page");
  await expect(hit).toBeVisible();
  await expect(hit.getByText("Design", { exact: true })).toBeVisible();
});

test("finds a card by a checklist item and shows its text", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  const cardId = await board.card(todo, "Release");
  await addChecklistItem(board.command, cardId, "run the widget migration");
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "widget migration");

  const hit = globalSearchOption(page, "Release");
  await expect(hit).toBeVisible();
  await expect(hit).toContainText("run the widget migration");
  await expect(hit.locator("mark")).toHaveText("widget migration");
});

test("groups card hits before board hits", async ({ page, board }) => {
  const other = await createSearchBoard(board.api, "Orion planning");
  const backlog = await other.column("Backlog");
  await other.card(backlog, "Orion roadmap");
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "Orion");

  const sections = globalSearchResults(page)
    .getByRole("listbox")
    .getByRole("group");
  await expect(sections).toHaveCount(2);
  await expect(sections.nth(0)).toHaveAttribute("aria-label", "Cards");
  await expect(sections.nth(1)).toHaveAttribute("aria-label", "Boards");
  await expect(globalSearchSection(page, "Cards")).toContainText(
    "Orion roadmap",
  );
  await expect(globalSearchSection(page, "Boards")).toContainText(
    "Orion planning",
  );
});

test("shows an empty result for a query that matches nothing", async ({
  page,
  board,
}) => {
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "no-such-search-hit");

  await expect(globalSearchResults(page)).toContainText("Nothing found.");
  await expect(globalSearchResults(page).getByRole("option")).toHaveCount(0);
});

test("matches regardless of case and surrounding whitespace", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Buy milk");
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "  bUy  ");

  const hit = globalSearchOption(page, "Buy milk");
  await expect(hit).toBeVisible();
  await expect(hit.locator("mark")).toHaveText("Buy");
});

test("clears the query when the palette is reopened", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Buy milk");
  await board.open(page);
  await openGlobalSearch(page);
  await searchGlobally(page, "Buy");
  await expect(globalSearchOption(page, "Buy milk")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(globalSearchInput(page)).toBeHidden();

  await openGlobalSearch(page);

  await expect(globalSearchInput(page)).toHaveValue("");
  await expect(globalSearchResults(page)).toContainText(
    "Type to search titles, descriptions, labels, checklists, comments and visible attachment file names across all boards.",
  );
});

test("caps each result group and expands them with Show all", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  for (let index = 0; index < 21; index += 1) {
    await board.card(todo, `Cap result ${String(index).padStart(2, "0")}`);
  }
  // The board-title hit must survive the card group's 20-hit cap.
  await createSearchBoard(board.api, "Cap result");
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "Cap result");

  const results = globalSearchResults(page);
  await expect(results.getByRole("option")).toHaveCount(21);
  await expect(
    globalSearchSection(page, "Cards").getByRole("option"),
  ).toHaveCount(20);
  await expect(globalSearchSection(page, "Boards")).toContainText("Cap result");
  await expect(results).toContainText("20 of 21");

  await page.getByTestId("search-show-all").click();

  await expect(results.getByRole("option")).toHaveCount(22);
  await expect(
    globalSearchSection(page, "Cards").getByRole("option"),
  ).toHaveCount(21);
  await expect(page.getByTestId("search-show-all")).toBeHidden();
});

test("keeps the board selected when Show all expands the cards", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  for (let index = 0; index < 21; index += 1) {
    await board.card(todo, `Cursor result ${String(index).padStart(2, "0")}`);
  }
  const target = await createSearchBoard(board.api, "Cursor result");
  await board.open(page);
  await openGlobalSearch(page);
  await searchGlobally(page, "Cursor result");

  const results = globalSearchResults(page);
  await expect(results.getByRole("option")).toHaveCount(21);
  // Card hits occupy the first 20 rows; the board hit is last.
  for (let index = 0; index < 20; index += 1) {
    await page.keyboard.press("ArrowDown");
  }
  const selected = results.getByRole("option", { selected: true });
  await expect(selected).toContainText("Cursor result");
  await expect(selected.getByTestId("search-type-badge")).toHaveAttribute(
    "data-type",
    "board",
  );

  await page.getByTestId("search-show-all").click();
  const stillSelected = results.getByRole("option", { selected: true });
  await expect(stillSelected).toContainText("Cursor result");
  await expect(stillSelected.getByTestId("search-type-badge")).toHaveAttribute(
    "data-type",
    "board",
  );
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(new RegExp(`/board/${target.id}`));
});

test("opens the card dialog from a search hit", async ({ page, board }) => {
  const other = await createSearchBoard(board.api, "Product board");
  const roadmap = await other.column("Roadmap");
  const cardId = await other.card(roadmap, "Ship release");
  await board.open(page);
  await openGlobalSearch(page);
  await searchGlobally(page, "Ship release");

  await globalSearchOption(page, "Ship release").click();

  await expect(page).toHaveURL(
    new RegExp(`/board/${other.id}\\?card=${cardId}`),
  );
  const dialog = page.getByRole("dialog", { name: "Card details" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Ship release",
  );

  // Back restores the source board together with its search query.
  await dialog.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/board/${board.id}\\?search=1$`));
  await expect(globalSearchInput(page)).toHaveValue("Ship release");
  await expect(page.getByRole("heading", { name: board.title })).toBeVisible();
});

test("opens the board from a board-title hit", async ({ page, board }) => {
  const other = await createSearchBoard(board.api, "Research board");
  await board.open(page);
  await openGlobalSearch(page);
  await searchGlobally(page, "Research");

  const hit = globalSearchSection(page, "Boards")
    .getByRole("option")
    .filter({ hasText: "Research board" });
  await expect(hit.locator("mark")).toHaveText("Research");
  await hit.click();

  await expect(page).toHaveURL(new RegExp(`/board/${other.id}`));
  await expect(
    page.getByRole("heading", { name: "Research board" }),
  ).toBeVisible();
});

test("moves through results with the arrow keys and opens with Enter", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Keyboard first");
  await board.card(todo, "Keyboard second");
  await board.open(page);
  await openGlobalSearch(page);
  await searchGlobally(page, "Keyboard");
  const options = globalSearchResults(page).getByRole("option");
  await expect(options).toHaveCount(2);

  await page.keyboard.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");

  const dialog = page.getByRole("dialog", { name: "Card details" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Keyboard second",
  );
});

test("marks an archived card with the archived badge", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  const cardId = await board.card(todo, "Retro notes");
  await archiveCard(board, cardId);
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "Retro notes");

  const hit = globalSearchOption(page, "Retro notes");
  await expect(hit).toBeVisible();
  await expect(hit).toContainText("Archived");
});

test("opens an archived card from an archived board", async ({
  page,
  board,
}) => {
  const archived = await createSearchBoard(board.api, "Old roadmap");
  const done = await archived.column("Done");
  const cardId = await archived.card(done, "Retro notes");
  await archiveCard(archived, cardId);
  await archiveBoard(archived);
  await board.open(page);
  await openGlobalSearch(page);
  await searchGlobally(page, "Retro notes");

  const hit = globalSearchOption(page, "Retro notes");
  await expect(hit).toContainText("Old roadmap");
  await expect(hit).toContainText("Archived");
  await hit.click();

  await expect(page).toHaveURL(
    new RegExp(`/board/${archived.id}\\?card=${cardId}`),
  );
  const dialog = page.getByRole("dialog", { name: "Card details" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Retro notes",
  );
  // The archived board is a read-only view (QA-03): the deep link cannot
  // edit the card or start a comment/checklist.
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveAttribute(
    "readonly",
    "",
  );
  const notice = dialog.getByTestId("archived-board-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("This board is archived and read-only.");
  await expect(
    notice.getByRole("button", { name: "Restore board" }),
  ).toBeVisible();
  await expect(dialog.getByTestId("comment-input")).toHaveCount(0);
  // Restoring from the notice turns the same deep link back into an editor.
  await notice.getByRole("button", { name: "Restore board" }).click();
  await expect(dialog.getByTestId("archived-board-notice")).toHaveCount(0);
  await expect(
    dialog.getByRole("textbox", { name: "Title" }),
  ).not.toHaveAttribute("readonly");
});

test("scrolls the keyboard selection into view", async ({ page, board }) => {
  const todo = await board.column("Todo");
  for (let index = 0; index < 20; index += 1) {
    await board.card(todo, `Scroll result ${String(index).padStart(2, "0")}`);
  }
  await board.open(page);
  await openGlobalSearch(page);
  await searchGlobally(page, "Scroll result");
  const options = globalSearchResults(page).getByRole("option");
  await expect(options).toHaveCount(20);

  for (let index = 0; index < 19; index += 1) {
    await page.keyboard.press("ArrowDown");
  }

  await expect(options.nth(19)).toHaveAttribute("aria-selected", "true");
  await expect(options.nth(19)).toBeInViewport();
});

test("explains that an archived board cannot be opened from search", async ({
  page,
  board,
}) => {
  const archived = await createSearchBoard(board.api, "Archived board");
  await archiveBoard(archived);
  await board.open(page);
  await openGlobalSearch(page);
  await searchGlobally(page, "Archived board");

  await globalSearchSection(page, "Boards")
    .getByRole("option")
    .filter({ hasText: "Archived board" })
    .click();

  await expect(
    page.getByText(
      "This board is archived. Restore it from the board switcher to open it.",
    ),
  ).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/board/${board.id}`));
});

test("ranks active boards before archived boards", async ({ page, board }) => {
  const active = await createSearchBoard(board.api, "Rank active");
  const archived = await createSearchBoard(board.api, "Rank archived");
  await archiveBoard(archived);
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "Rank");

  const boards = globalSearchSection(page, "Boards").getByRole("option");
  await expect(boards).toHaveCount(2);
  await expect(boards.nth(0)).toContainText("Rank active");
  await expect(boards.nth(0)).not.toContainText("Archived");
  await expect(boards.nth(1)).toContainText("Rank archived");
  await expect(boards.nth(1)).toContainText("Archived");
});

test("ranks active-board cards before archived-board cards", async ({
  page,
  board,
}) => {
  const active = await createSearchBoard(board.api, "Rank cards active");
  const activeColumn = await active.column("Todo");
  const activeCard = await active.card(activeColumn, "Rank hit");
  const archived = await createSearchBoard(board.api, "Rank cards archived");
  const archivedColumn = await archived.column("Todo");
  await archived.card(archivedColumn, "Rank hit");
  await archiveBoard(archived);
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "Rank hit");

  const cards = globalSearchSection(page, "Cards").getByRole("option");
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toContainText("Rank cards active");
  await expect(cards.nth(0)).not.toContainText("Archived");
  await expect(cards.nth(1)).toContainText("Rank cards archived");
  await expect(cards.nth(1)).toContainText("Archived");

  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(
    new RegExp(`/board/${active.id}\\?card=${activeCard}$`),
  );
  const dialog = page.getByRole("dialog", { name: "Card details" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Rank hit",
  );
});

test("handles whitespace-only, max length and ArrowUp", async ({
  page,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Arrow one");
  await board.card(todo, "Arrow two");
  await board.open(page);
  await openGlobalSearch(page);

  await searchGlobally(page, "   ");
  await expect(globalSearchResults(page)).toContainText(
    "Type to search titles, descriptions, labels, checklists, comments and visible attachment file names across all boards.",
  );
  await expect(globalSearchResults(page)).not.toContainText("Nothing found.");

  await searchGlobally(page, "x".repeat(200));
  await globalSearchInput(page).press("x");
  await expect(globalSearchInput(page)).toHaveValue("x".repeat(200));
  await expect(page.getByTestId("search-query-limit")).toBeVisible();

  await searchGlobally(page, "Arrow");
  const options = globalSearchResults(page).getByRole("option");
  await expect(options).toHaveCount(2);
  await page.keyboard.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");

  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Card details" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Arrow one",
  );
});
