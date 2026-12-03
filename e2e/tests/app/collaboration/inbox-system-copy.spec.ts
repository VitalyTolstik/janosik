import { test, expect } from "@/fixtures/board.js";
import { appUrl } from "@/helpers/urls.js";

/**
 * JC-125: system notification rows follow the current UI language; only the
 * agent-authored mention excerpt stays as written.
 */

test("renders system copy in the current UI language with stored-text fallback", async ({
  page,
  board,
}) => {
  const stored = (index: number) => ({
    id: `stored-${index}`,
    boardId: null,
    cardId: null,
    cardState: null,
    boardArchived: false,
    readAt: null,
    createdAt: Date.now() - index * 1_000,
  });
  const rows = [
    {
      ...stored(0),
      type: "agent.blocked",
      category: "approval",
      title: "Agent blocked",
      body: "Agent Atlas reported a blocker on a card.",
      data: { cardId: "card-1", agentName: "Atlas" },
    },
    {
      ...stored(1),
      type: "claim.expired",
      category: "system",
      title: "Захват карточки истёк",
      body: "Захват карточки агентом Atlas истёк.",
      data: { cardId: "card-1", agentName: "Atlas" },
    },
    {
      ...stored(2),
      type: "approval.requested",
      category: "approval",
      title: "Approval needed",
      body: "An agent requested approval for card.move.",
      data: { approvalId: "approval-1", risk: "high" },
    },
    {
      ...stored(3),
      type: "card.assigned",
      category: "system",
      title: "Новое назначение",
      body: "Анна назначила вам карточку.",
      data: { actorName: "Anna", cardIds: ["card-1"] },
    },
    {
      ...stored(4),
      type: "comment.mention",
      category: "mention",
      title: "Stored mention title",
      body: "Stored mention body",
      data: {
        cardId: "card-1",
        commentId: "comment-1",
        actorName: "Anna",
        boardTitle: "Website",
        cardTitle: "Checkout",
        excerpt: "Stored excerpt stays as written",
      },
    },
  ];

  await board.open(page);
  await page.route(/\/api\/v1\/users\/me\/notifications\?/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: rows,
        nextCursor: null,
        unreadCount: rows.length,
        counts: {
          all: rows.length,
          mentions: 1,
          approvals: 2,
          system: 2,
        },
      }),
    });
  });

  for (const locale of ["ru", "en"] as const) {
    await page.setViewportSize({ width: 1440, height: 900 });
    if (locale === "ru") {
      await page.evaluate(() => localStorage.setItem("janosik-lang", "ru"));
    }
    await page.goto(new URL(`inbox?lng=${locale}`, appUrl).href);
    await expect(page.getByTestId("inbox-page")).toBeVisible();
    await expect(page.getByTestId("inbox-workspace-panel")).toBeVisible();
    await expect(page.getByTestId("inbox-row")).toHaveCount(5);

    if (locale === "ru") {
      await expect(page.getByText("Агент заблокирован")).toBeVisible();
      await expect(page.getByText("Захват карточки истёк")).toBeVisible();
      await expect(page.getByText("Требуется подтверждение")).toBeVisible();
      await expect(
        page.getByText("Новое назначение", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("Agent blocked")).toHaveCount(0);
    } else {
      await expect(page.getByText("Agent blocked")).toBeVisible();
      await expect(page.getByText("Card claim expired")).toBeVisible();
      await expect(page.getByText("Approval needed")).toBeVisible();
      await expect(
        page.getByText("New card assignment", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("Захват карточки истёк")).toHaveCount(0);
    }

    // Agent-authored mention text is never translated.
    await expect(page.getByTestId("inbox-mention-excerpt")).toContainText(
      "Stored excerpt stays as written",
    );
  }
});
