import { test, expect } from "@/fixtures/member.js";
import { login } from "@/fixtures/auth.js";
import { getBoard } from "@/helpers/boards.js";
import { createAgentSession } from "@/helpers/agents.js";
import { appUrl } from "@/helpers/urls.js";
import type { Request } from "@playwright/test";

/**
 * INBOX-12: one bell click opens the full inbox in the shared workspace panel
 * on every width. A plain row click marks read then follows the deep link and
 * Back returns to the same list; modifier click leaves the row unread.
 * Approval decisions stay in Agents, linked from the same panel.
 */
test("attention rows deep-link, mark read on plain click and keep modifier clicks unread", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  const personalStreams = new Set<Request>();
  const context = page.context();
  context.on("request", (request) => {
    if (request.url().endsWith("/api/v1/users/me/events"))
      personalStreams.add(request);
  });
  context.on("requestfinished", (request) => personalStreams.delete(request));
  context.on("requestfailed", (request) => personalStreams.delete(request));
  const column = await board.column("Todo");
  const card = await board.card(column, "Blocked card");
  const issueKey = (await getBoard(board.api, board.id)).cards[card]?.issueKey;
  expect(issueKey).toBeTruthy();
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "Attention agent",
    sessionName: "Blocker session",
    currentCardId: card,
  });
  try {
    const blockerComments: string[] = [];
    for (const text of ["Blocked on review", "Blocked on deploy"]) {
      const response = await agent.api.post(`/api/v1/cards/${card}/comments`, {
        headers: { "X-Agent-Session": agent.session.id },
        data: { text, kind: "blocker" },
      });
      expect(response.status(), await response.text()).toBe(201);
      const { id } = (await response.json()) as { id: string };
      blockerComments.push(id);
    }

    await board.open(page);
    const bell = page.getByTestId("notifications-bell");
    await expect(bell).toHaveAccessibleName(
      "Inbox, 2 new: 2 unread updates · 0 invitations",
    );
    await bell.click();

    const panel = page.getByTestId("inbox-workspace-panel");
    await expect(panel).toBeVisible();
    await expect(page).toHaveURL(/\/inbox(?:\?|$)/);
    await expect(page.getByTestId("inbox-tabs")).toBeVisible();
    await expect(page.getByTestId("inbox-sheet-handle")).toHaveCount(0);
    const rows = page.getByTestId("inbox-row");
    await expect(rows).toHaveCount(2);
    await expect(page.getByTestId("inbox-tab-count-all")).toHaveText("2");
    await expect(page.getByTestId("inbox-tab-count-approvals")).toHaveText("2");

    const link = rows.first().getByTestId("inbox-row-link");
    await expect(link).toHaveAttribute(
      "href",
      new RegExp("cardKey=" + issueKey + "&comment="),
    );
    const linkTarget = new URL((await link.getAttribute("href"))!, appUrl);
    const blockerId = linkTarget.searchParams.get("comment")!;
    expect(blockerComments).toContain(blockerId);

    // Plain click: mark read, then the existing card deep link.
    await link.click();
    await expect(panel).toBeHidden();
    await expect(
      page.getByRole("dialog", { name: "Card details" }),
    ).toBeVisible();
    expect(new URL(page.url()).searchParams.get("card")).toBe(card);
    await expect(
      page.locator('[data-comment-id="' + blockerId + '"]'),
    ).toHaveAttribute("data-search-highlight", "true");
    // Back from the card restores the previous inbox list and tab.
    await page
      .getByRole("dialog", { name: "Card details" })
      .getByRole("button", { name: "Back", exact: true })
      .click();
    await expect(
      page.getByRole("dialog", { name: "Card details" }),
    ).toBeHidden();
    const restored = page.getByTestId("inbox-workspace-panel");
    await expect(restored).toBeVisible();
    await expect(page.getByTestId("inbox-tab-all")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(bell).toHaveAccessibleName(
      "Inbox, 1 new: 1 unread update · 0 invitations",
    );

    // Approvals tab is an update list with a link to the decision surface.
    await restored.getByTestId("inbox-tab-approvals").click();
    await expect(
      restored.getByText("Approval decisions happen in Agents"),
    ).toBeVisible();
    await expect(
      restored.getByRole("link", { name: "Open Agents" }),
    ).toHaveAttribute("href", /\/agents$/);

    // A tab reset from the bell returns to All and hands focus to the panel.
    await restored.getByTestId("inbox-tab-mentions").click();
    await expect(restored.getByTestId("inbox-tab-mentions")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await bell.click();
    await expect(restored.getByTestId("inbox-tab-all")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(
      restored.getByRole("heading", { name: "Inbox" }),
    ).toBeFocused();

    // Modifier click opens the browser tab without marking the row read.
    const otherBoardTab = await page.context().newPage();
    await otherBoardTab.goto(new URL(`board/${board.id}`, appUrl).href);
    await expect(
      otherBoardTab.getByRole("heading", { name: board.title }),
    ).toBeVisible();
    await expect.poll(() => personalStreams.size).toBe(1);
    const unreadLink = page
      .getByTestId("inbox-row")
      .filter({ has: page.getByTestId("inbox-unread-dot") })
      .first()
      .getByTestId("inbox-row-link");
    const [popup] = await Promise.all([
      page.context().waitForEvent("page"),
      unreadLink.click({ modifiers: ["Control"] }),
    ]);
    await expect(
      otherBoardTab.getByRole("heading", { name: board.title }),
    ).toBeVisible();
    await popup.close();
    await expect(bell).toHaveAccessibleName(
      "Inbox, 1 new: 1 unread update · 0 invitations",
    );

    // Mark-all is the active tab's scope; All clears the remaining update.
    await restored.getByTestId("inbox-page-mark-all").click();
    await expect(bell).toHaveAccessibleName("Inbox");
    await expect(page.getByTestId("notifications-badge")).toHaveCount(0);
  } finally {
    await agent.dispose();
  }
});

test("archived-board mention and assignment rows link and copy a live card deep link", async ({
  page,
  context,
  board,
  member,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const column = await board.column("Todo");
  const card = await board.card(column, "Archived board card");
  const issueKey = (await getBoard(board.api, board.id)).cards[card]?.issueKey;
  expect(issueKey).toBeTruthy();

  const mentioned = await member.api.post(`/api/v1/cards/${card}/comments`, {
    data: {
      text: `[@Owner](https://janosik.invalid/mention/${board.userId})`,
    },
  });
  expect(mentioned.status(), await mentioned.text()).toBe(201);
  const { id: commentId } = (await mentioned.json()) as { id: string };
  await member.command({
    type: "SET_CARD_ASSIGN",
    cardId: card,
    assigneeId: board.userId,
  });
  await board.command({ type: "ARCHIVE_BOARD" });

  await login(page, board.user);
  await expect(page.getByTestId("account-trigger")).toBeVisible();
  await page.goto(new URL("inbox", appUrl).href);

  const archivedTag = page.getByTestId("inbox-board-archived");
  await expect(archivedTag).toHaveCount(2);

  const mentionRow = page.locator(
    '[data-testid="inbox-row"][data-attention-type="comment.mention"]',
  );
  const assignmentRow = page.locator(
    '[data-testid="inbox-row"][data-attention-type="card.assigned"]',
  );
  const assignmentContext = assignmentRow.getByTestId("inbox-card-context");
  await expect(assignmentContext).toContainText(issueKey!);
  await expect(assignmentContext).toContainText("Archived board card");
  for (const row of [mentionRow, assignmentRow]) {
    const href = await row.getByTestId("inbox-row-link").getAttribute("href");
    expect(href).not.toBeNull();
    const target = new URL(href!, appUrl);
    expect(target.pathname).toContain(`/board/${board.id}`);
    expect(target.searchParams.get("cardKey")).toBe(issueKey);
    expect(target.searchParams.get("comment")).toBe(
      row === mentionRow ? commentId : null,
    );
  }

  // Copy-link returns the same safe card deep link, not a bare archive URL.
  await assignmentRow.getByTestId("inbox-row-actions").click();
  await page.getByTestId("inbox-row-copy-link").click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const copiedTarget = new URL(copied);
  expect(copiedTarget.pathname).toContain(`/board/${board.id}`);
  expect(copiedTarget.searchParams.get("cardKey")).toBe(issueKey);

  // The archived board is read-only but reachable via the explicit card link.
  await page.goto(copied);
  await expect(page).toHaveURL(new RegExp(`/board/${board.id}`));
  const cardDialog = page.getByRole("dialog", { name: "Card details" });
  await expect(cardDialog).toBeVisible();
  await expect(
    cardDialog.getByText("This board is archived and read-only."),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(cardDialog).toBeHidden();
  // Closing the card on an archived board with no other active board sends
  // the app to the all-archived home, so the header's Switch board control is
  // not on this surface. The bare ?archived=1 route below covers the header.

  // The safe route without a single card (multi-card batch) also stays on the
  // archived board instead of being redirected home.
  await page.goto(new URL(`board/${board.id}?archived=1`, appUrl).href);
  await expect(page).toHaveURL(new RegExp(`/board/${board.id}`));
  await expect(
    page.getByRole("button", { name: "Switch board" }),
  ).toBeVisible();

  // A plain row click follows the same link instead of redirecting home.
  await page.goto(new URL("inbox", appUrl).href);
  await mentionRow.getByTestId("inbox-row-link").click();
  await expect(page).toHaveURL(new RegExp(`/board/${board.id}`));
});

test.describe("390 px inbox panel", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test("opens the full inbox in the shared panel and closes on Escape", async ({
    page,
    board,
  }) => {
    await board.open(page);
    const bell = page.getByTestId("notifications-bell");
    await bell.tap();

    const panel = page.getByTestId("inbox-workspace-panel");
    await expect(panel).toBeVisible();
    await expect(page).toHaveURL(/\/inbox(?:\?|$)/);
    await expect(page.getByTestId("inbox-sheet-handle")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByTestId("inbox-tab-all")).toBeVisible();
    await expect(page.getByTestId("inbox-tab-mentions")).toBeVisible();
    await expect(page.getByTestId("inbox-tab-invitations")).toBeVisible();
    await expect(page.getByTestId("inbox-tab-approvals")).toBeVisible();
    await expect(page.getByTestId("inbox-tab-system")).toBeVisible();
    await expect(panel.getByRole("heading", { name: "Inbox" })).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(bell).toBeFocused();
  });

  test("keeps the category strip pinned while the list scrolls", async ({
    page,
    board,
    playwright,
    testIp,
  }) => {
    const column = await board.column("Todo");
    const card = await board.card(column, "Pinned strip card");
    const agent = await createAgentSession(playwright, board, testIp, {
      tokenName: "Pinned strip agent",
      sessionName: "Pinned strip session",
      currentCardId: card,
    });
    try {
      for (let index = 0; index < 14; index += 1) {
        const response = await agent.api.post(
          `/api/v1/cards/${card}/comments`,
          {
            headers: { "X-Agent-Session": agent.session.id },
            data: { text: `Blocked note ${index}`, kind: "blocker" },
          },
        );
        expect(response.status(), await response.text()).toBe(201);
      }

      await board.open(page);
      await page.getByTestId("notifications-bell").tap();
      const panel = page.getByTestId("inbox-workspace-panel");
      await expect(panel).toBeVisible();
      await expect(page.getByTestId("inbox-row").first()).toBeVisible();

      // The first page holds ten rows; load the rest so the list is taller
      // than the panel in every viewport before measuring wheel/touch scroll.
      const loadMore = page.getByTestId("inbox-load-more");
      if (await loadMore.isVisible().catch(() => false)) {
        await loadMore.click();
      }
      await expect
        .poll(() => page.getByTestId("inbox-row").count())
        .toBeGreaterThanOrEqual(14);

      // JC-125: the list owns its scroll within the panel; the sticky
      // category strip sits above it and never scrolls away.
      const scroller = page.getByTestId("inbox-scroll");
      await expect
        .poll(() =>
          scroller.evaluate((node) => node.scrollHeight - node.clientHeight),
        )
        .toBeGreaterThan(100);
      const tabsBefore = await page
        .getByTestId("inbox-tabs")
        .evaluate((node) => node.getBoundingClientRect().top);
      await scroller.hover();
      await page.mouse.wheel(0, 320);
      await expect
        .poll(() => scroller.evaluate((node) => node.scrollTop))
        .toBeGreaterThan(0);
      const tabsAfter = await page
        .getByTestId("inbox-tabs")
        .evaluate((node) => node.getBoundingClientRect().top);
      expect(Math.abs(tabsAfter - tabsBefore)).toBeLessThanOrEqual(2);

      await scroller.evaluate((node) => {
        node.scrollTop = 0;
      });
      await scroller.focus();
      await page.keyboard.press("PageDown");
      await expect
        .poll(() => scroller.evaluate((node) => node.scrollTop))
        .toBeGreaterThan(0);

      // Touch: a real finger swipe over the list scrolls the same element.
      // `Input.synthesizeScrollGesture` is flaky on CI; dispatch the touch
      // sequence explicitly so the native scroll sees the same events a
      // finger produces.
      await scroller.evaluate((node) => {
        node.scrollTop = 0;
      });
      const box = await scroller.boundingBox();
      expect(box).not.toBeNull();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setTouchEmulationEnabled", {
        enabled: true,
        maxTouchPoints: 1,
      });
      const x = box!.x + box!.width / 2;
      const startY = box!.y + box!.height * 0.8;
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y: startY, id: 1 }],
      });
      for (let step = 1; step <= 8; step += 1) {
        const y = startY - (box!.height * 0.6 * step) / 8;
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y, id: 1 }],
        });
        await page.waitForTimeout(16);
      }
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await cdp.detach();
      await expect
        .poll(() => scroller.evaluate((node) => node.scrollTop))
        .toBeGreaterThan(0);
      await expect(page.getByTestId("inbox-tab-all")).toBeVisible();
    } finally {
      await agent.dispose();
    }
  });
});
