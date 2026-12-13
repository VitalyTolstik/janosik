import { randomUUID } from "node:crypto";
import { test, expect } from "@/fixtures/board.js";
import {
  archiveCard,
  archiveSearchInput,
  openArchive,
} from "@/helpers/search.js";
import { appUrl, instanceUrl } from "@/helpers/urls.js";
import { createExtraBoard, getBoard } from "@/helpers/boards.js";
import {
  calendarDay,
  openCalendar,
  openTable,
  tableRow,
  todayKey,
} from "@/helpers/views.js";

test("inserts a named private link in a description and a comment", async ({
  board,
  page,
  request,
}) => {
  const todo = await board.column("Todo");
  const source = await board.card(todo, "Plan follow-up");
  const title = "Release [QA] (next) _first_ <review> &amp;";
  const target = await board.card(todo, title);
  const issueKey = (await getBoard(board.api, board.id)).cards[target]
    ?.issueKey;
  expect(issueKey).toBeTruthy();

  await board.open(page);
  await page.goto(
    new URL("board/" + board.id + "?card=" + source, appUrl).href,
  );
  const dialog = page.getByRole("dialog", { name: "Card details" });
  const description = dialog
    .locator(".janosik-md-content[contenteditable=true]")
    .first();
  await description.fill("Before After");
  await description.press("End");
  for (let distance = 0; distance < "After".length; distance++) {
    await description.press("ArrowLeft");
  }
  await dialog
    .getByRole("button", { name: "Insert Janosik link", exact: true })
    .first()
    .click();
  const dismissed = page.getByRole("dialog", { name: "Insert Janosik link" });
  await dismissed.getByRole("searchbox").fill(issueKey!.toLowerCase());
  await page.keyboard.press("Escape");
  await expect(dismissed).toBeHidden();
  await expect(description).toBeFocused();
  await page.keyboard.insertText("HERE ");
  await expect(description).toHaveText("Before HERE After");
  await description.fill("Before!");
  const insertLink = async () => {
    const picker = page.getByRole("dialog", { name: "Insert Janosik link" });
    await picker.getByRole("searchbox").fill(issueKey!.toLowerCase());
    await picker.getByRole("button", { name: new RegExp(issueKey!) }).click();
  };
  await dialog
    .getByRole("button", { name: "Insert Janosik link", exact: true })
    .first()
    .click();
  await insertLink();
  const linkName = issueKey + " · " + title;
  const href = new RegExp(
    "cardKey=" + issueKey + "#janosik-private-reference$",
  );
  await expect(
    description.getByRole("link", { name: linkName }),
  ).toHaveAttribute("href", href);
  await expect(description).toContainText("Before");

  const composer = dialog.getByTestId("comment-input");
  await composer.locator("[contenteditable=true]").fill("Check!");
  await composer
    .getByRole("button", { name: "Insert Janosik link", exact: true })
    .click();
  await insertLink();
  await dialog.getByTestId("comment-send").click();
  await expect(
    dialog.getByTestId("comment").getByRole("link", { name: linkName }),
  ).toHaveAttribute("href", href);
  await page.reload();
  await expect(
    description.getByRole("link", { name: linkName }),
  ).toHaveAttribute("href", href);
  await expect(
    dialog.getByTestId("comment").getByRole("link", { name: linkName }),
  ).toHaveAttribute("href", href);
  for (const mode of ["live", "snapshot"]) {
    const created = await board.api.post(
      "/api/v1/boards/" + board.id + "/shares",
      {
        data: { mode, includeComments: true },
      },
    );
    expect(created.ok()).toBe(true);
    const { token } = (await created.json()) as { token: string };
    const publicPath = new URL("/api/v1/share/" + token, instanceUrl).href;
    const share = await request.get(publicPath);
    expect(share.ok()).toBe(true);
    const data = (await share.json()) as {
      board: { cards: Record<string, { description?: string }> };
    };
    expect(data.board.cards[source]?.description).toContain("Before");
    expect(data.board.cards[source]?.description).not.toContain(issueKey!);
    expect(data.board.cards[source]?.description).not.toContain(title);
    const comments = await request.get(
      publicPath + "/cards/" + source + "/comments",
    );
    expect(comments.ok()).toBe(true);
    expect(await comments.text()).not.toContain(issueKey!);
  }
});

test("finds newly created link targets on another board without reloading", async ({
  board,
  page,
}) => {
  const todo = await board.column("Todo");
  await board.card(todo, "Plan follow-up");
  const remote = await createExtraBoard(board.api, "Reference roadmap");
  const column = await remote.column("Backlog");
  await remote.card(column, "Existing remote card");
  const hydrated = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith(
      "/boards/" + remote.id + "/summary",
    ),
  );
  await board.open(page);
  await hydrated;
  await page.getByText("Plan follow-up", { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Card details" });
  await dialog
    .getByRole("button", { name: "Insert Janosik link", exact: true })
    .first()
    .click();
  const picker = page.getByRole("dialog", { name: "Insert Janosik link" });

  const title = "Fresh remote card";
  const epicTitle = "Fresh remote epic";
  await remote.card(column, title);
  await remote.command({
    type: "ADD_EPIC",
    epic: {
      id: randomUUID(),
      title: epicTitle,
      color: "rose",
      status: "active",
      position: 0,
      ownerId: board.userId,
      createdAt: 1,
      updatedAt: 1,
    },
  });
  const input = picker.getByRole("searchbox");
  await input.fill(title);
  await expect(
    picker.getByRole("button", { name: new RegExp(title) }),
  ).toBeVisible();
  await input.fill(epicTitle);
  await picker.getByRole("button", { name: new RegExp(epicTitle) }).click();
  await expect(
    dialog.getByRole("link", { name: new RegExp(epicTitle) }),
  ).toHaveAttribute(
    "href",
    new RegExp(
      "/board/" + remote.id + "[?]epicKey=EP-[0-9]+#janosik-private-reference$",
    ),
  );
});

for (const width of [390, 1440]) {
  test(
    "opens stable keys from table, calendar and archive at " + width + "px",
    async ({ board, page }) => {
      await page.setViewportSize({ width, height: 900 });
      const todo = await board.column("Todo");
      const id = await board.card(todo, "Scheduled task");
      const archiveId = await board.card(todo, "Old task");
      const data = await getBoard(board.api, board.id);
      const key = data.cards[id]?.issueKey;
      const archiveKey = data.cards[archiveId]?.issueKey;
      expect(key).toBeTruthy();
      expect(archiveKey).toBeTruthy();
      await board.command({
        type: "SET_CARD_DUE_DATE",
        cardId: id,
        dueDate: Date.now(),
      });
      await archiveCard(board, archiveId);
      await board.open(page);
      await openTable(page);
      await expect(
        tableRow(page, "Scheduled task").getByText(key!, { exact: true }),
      ).toBeVisible();

      await openCalendar(page);
      await calendarDay(page, todayKey())
        .getByTestId("calendar-chip")
        .filter({ hasText: "Scheduled task" })
        .click();
      const card = page.getByRole("dialog", { name: "Card details" });
      await expect(card).toContainText(key!);
      await card
        .getByRole("button", { name: "Close", exact: true })
        .first()
        .click();

      const archive = await openArchive(page);
      await archiveSearchInput(page).fill(archiveKey!.toLowerCase());
      await expect(archive.getByTestId("archive-row-title")).toHaveCount(1);
      await expect(
        archive
          .getByTestId("archive-row-title")
          .getByText(archiveKey!, { exact: true }),
      ).toBeVisible();
    },
  );
}
