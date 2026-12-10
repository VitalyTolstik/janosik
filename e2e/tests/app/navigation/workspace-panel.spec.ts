import { test, expect } from "@/fixtures/member.js";
import { createExtraBoard, getBoard } from "@/helpers/boards.js";
import { cardDialog } from "@/helpers/history.js";
import { appUrl } from "@/helpers/urls.js";

test("returns from a cross-board notification and its edit history to the filtered board", async ({
  page,
  board,
  member,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const col = await board.column("Todo");
  const card = await board.card(col, "Review this card");
  const issueKey = (await getBoard(board.api, board.id)).cards[card]?.issueKey;
  expect(issueKey).toBeTruthy();
  const mention = `[@Owner](https://janosik.invalid/mention/${board.userId})`;
  // Enough mention rows to give the inbox a real scroll position to restore.
  // The edited mention is created last so it stays on the first paged view.
  for (let index = 0; index < 12; index++) {
    const extra = await member.api.post(`/api/v1/cards/${card}/comments`, {
      data: { text: `${mention} Follow-up ${index}` },
    });
    expect(extra.status()).toBe(201);
  }
  const created = await member.api.post(`/api/v1/cards/${card}/comments`, {
    data: { text: `${mention} First draft` },
  });
  expect(created.status()).toBe(201);
  const { id: comment } = (await created.json()) as { id: string };
  expect(
    (
      await member.api.patch(`/api/v1/comments/${comment}`, {
        data: { text: `${mention} Corrected wording` },
      })
    ).ok(),
  ).toBeTruthy();

  // Mark the target read before opening the list: clicking a read row keeps
  // the current section layout, so the scroll position saved for Back is the
  // one the reader chose rather than a reflow from moving the row to Earlier.
  const listed = await board.api.get(
    "/api/v1/users/me/notifications?limit=50&category=mentions",
  );
  expect(listed.ok()).toBeTruthy();
  const { items } = (await listed.json()) as {
    items: Array<{ id: string; data?: { commentId?: string } | null }>;
  };
  const targetNotification = items.find(
    (row) => row.data?.commentId === comment,
  );
  expect(targetNotification).toBeDefined();
  const read = await board.api.post(
    `/api/v1/users/me/notifications/${targetNotification!.id}/read`,
  );
  expect(read.ok()).toBeTruthy();

  const origin = await createExtraBoard(board.api, "Origin board");
  const originColumn = await origin.column("Planning");
  await origin.card(originColumn, "Keep this result");
  for (let index = 0; index < 5; index++) await origin.column(`More ${index}`);
  await board.open(page);
  await page.goto(new URL(`board/${origin.id}?f.q=Keep`, appUrl).href);
  const main = page.getByTestId("board-main");
  await expect(main.getByText("Keep this result")).toBeVisible();

  await page.getByTestId("notifications-bell").click();
  const inbox = page.getByTestId("inbox-workspace-panel");
  await expect(inbox).toBeVisible();
  await expect(page).toHaveURL(/\/inbox(?:\?|$)/);
  await expect(main.getByText("Keep this result")).toBeVisible();
  await inbox.getByTestId("inbox-tab-mentions").click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("workspaceBoard"))
    .toBe(origin.id);
  const outer = main.locator('[data-workspace-scroll="columns"]');
  await outer.evaluate((node) => {
    node.scrollLeft = 280;
  });
  const saved = await outer.evaluate((node) => node.scrollLeft);
  expect(saved).toBeGreaterThan(0);

  // The inbox owns its inner scrollport; the panel shell no longer scrolls.
  const inboxScroll = inbox.getByTestId("inbox-scroll");
  await expect
    .poll(() => inboxScroll.evaluate((node) => node.scrollHeight))
    .toBeGreaterThan(600);
  // The category strip stays pinned above the inner scrollport.
  const tabsBeforeScroll = await inbox
    .getByTestId("inbox-tabs")
    .evaluate((node) => node.getBoundingClientRect().top);
  const inboxScrollTop = await inboxScroll.evaluate(async (node) => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return Math.min(240, node.scrollHeight - node.clientHeight);
  });
  expect(inboxScrollTop).toBeGreaterThan(0);
  await inboxScroll.evaluate((node, top) => {
    node.scrollTop = top;
  }, inboxScrollTop);
  await inboxScroll.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => resolve(null))),
  );
  const savedInboxScroll = await inboxScroll.evaluate((node) => node.scrollTop);
  expect(savedInboxScroll).toBeGreaterThan(0);
  const tabsAfterScroll = await inbox
    .getByTestId("inbox-tabs")
    .evaluate((node) => node.getBoundingClientRect().top);
  expect(Math.abs(tabsAfterScroll - tabsBeforeScroll)).toBeLessThanOrEqual(2);

  const mentionLink = inbox
    .getByTestId("inbox-row-link")
    .filter({ hasText: "First draft" })
    .first();
  await expect(mentionLink).toHaveAttribute(
    "href",
    new RegExp(`/board/${board.id}\\?cardKey=${issueKey}&comment=${comment}`),
  );
  // Click without scrolling the list so the saved position is the one a
  // user would actually return to.
  await mentionLink.evaluate((node) => (node as HTMLElement).click());
  await expect(cardDialog(page)).toBeVisible();
  await expect(inbox).toBeHidden();
  const row = cardDialog(page).locator(`[data-comment-id="${comment}"]`);
  await expect(row).toContainText("Corrected wording");
  await row.getByTestId("comment-edited").click();
  const revisions = page.getByRole("complementary", { name: "Edit history" });
  await expect(revisions).toContainText("Corrected wording");
  await expect(cardDialog(page)).toBeHidden();
  await test.info().attach("workspace-comment-history", {
    body: await page.screenshot({ animations: "disabled" }),
    contentType: "image/png",
  });
  expect(new URL(page.url()).searchParams.get("commentHistory")).toBe(comment);

  await revisions.getByRole("button", { name: "Back", exact: true }).click();
  await expect(cardDialog(page)).toBeVisible();
  await expect(row.getByTestId("comment-edited")).toBeFocused();
  await page.goForward();
  await expect(revisions).toContainText("Corrected wording");
  await page.goBack();
  await cardDialog(page)
    .getByRole("button", { name: "Back", exact: true })
    .click();
  await expect(inbox).toBeVisible();
  await expect(inbox.getByTestId("inbox-tab-mentions")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect
    .poll(() => inboxScroll.evaluate((node) => node.scrollTop))
    .toBe(savedInboxScroll);
  await expect(page.getByRole("heading", { name: origin.title })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("f.q")).toBe("Keep");
  await expect
    .poll(() => outer.evaluate((node) => node.scrollLeft))
    .toBe(saved);
  await test.info().attach("workspace-back-to-inbox", {
    body: await page.screenshot({ animations: "disabled" }),
    contentType: "image/png",
  });

  await page.reload();
  await expect(inbox.getByTestId("inbox-tab-mentions")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("heading", { name: origin.title })).toBeVisible();
});

test("resolves standalone revisions and refuses a comment from a different card", async ({
  page,
  board,
}) => {
  const col = await board.column("Todo");
  const card = await board.card(col, "First card");
  const otherCard = await board.card(col, "Second card");
  const created = await board.api.post(`/api/v1/cards/${card}/comments`, {
    data: { text: "First revision" },
  });
  expect(created.status()).toBe(201);
  const { id: comment } = (await created.json()) as { id: string };
  expect(
    (
      await board.api.patch(`/api/v1/comments/${comment}`, {
        data: { text: "New revision" },
      })
    ).ok(),
  ).toBeTruthy();

  await board.open(page);
  function historyUrl(cardId: string) {
    return new URL(
      `board/${board.id}?card=${cardId}&commentHistory=${comment}`,
      appUrl,
    ).href;
  }
  await page.goto(historyUrl(card));
  const history = page.getByRole("complementary", { name: "Edit history" });
  await expect(history).toContainText("New revision");
  await page.reload();
  await expect(history).toContainText("New revision");

  const rejected = await board.api.get(
    `/api/v1/cards/${otherCard}/comments/${comment}/revisions`,
  );
  expect(rejected.status()).toBe(404);
  await page.goto(historyUrl(otherCard));
  await expect(history.getByTestId("comment-history-gone")).toHaveText(
    /Comment history is unavailable/,
  );
  await expect(history).not.toContainText("New revision");
  await expect(page).toHaveURL(historyUrl(otherCard));
  await history.getByRole("button", { name: "Back", exact: true }).click();
  await expect(cardDialog(page)).toBeVisible();
  await expect(history).toBeHidden();
  await expect(cardDialog(page)).not.toContainText("New revision");
});
