import type { Page, Route } from "@playwright/test";

import { test, expect } from "@/fixtures/board.js";
import { appUrl } from "@/helpers/urls.js";

/**
 * JC-125: the inbox asks for ten rows, follows the server cursor on "Show
 * more", and keeps its sticky tabs while the list scrolls. The system copy is
 * rendered from the current UI language, not the language frozen when the row
 * was written.
 */

type Kind = "mention" | "approval" | "system";

const TYPE_BY_KIND: Record<Kind, string> = {
  mention: "comment.mention",
  approval: "agent.blocked",
  system: "card.assigned",
};

function row(kind: Kind, index: number) {
  const id = `${kind}-${index}`;
  const createdAt = Date.now() - index * 1_000;
  const type = TYPE_BY_KIND[kind];
  const base = {
    id,
    type,
    category: kind,
    boardId: null,
    cardId: null,
    cardState: null,
    boardArchived: false,
    data: null,
    readAt: null,
    createdAt,
  };
  if (kind === "mention") {
    return {
      ...base,
      title: "Stored mention title",
      body: null,
      data: {
        cardId: "card-1",
        commentId: `comment-${index}`,
        actorName: "Anna",
        boardTitle: "Website",
        cardTitle: "Checkout",
        excerpt: "Could you check this, @Mira?",
      },
    };
  }
  if (kind === "approval") {
    return {
      ...base,
      title: "Agent blocked",
      body: "Agent Atlas reported a blocker on a card.",
      data: { cardId: "card-1", agentName: "Atlas" },
    };
  }
  return {
    ...base,
    title: "Новое назначение",
    body: "Анна назначила вам карточку.",
    data: { actorName: "Anna", cardIds: ["card-1"] },
  };
}

function rowsFor(category: string | null) {
  if (category === "mentions") {
    return Array.from({ length: 15 }, (_, index) => row("mention", index));
  }
  if (category === "approvals") {
    return Array.from({ length: 15 }, (_, index) => row("approval", index));
  }
  if (category === "system") {
    return Array.from({ length: 15 }, (_, index) => row("system", index));
  }
  return [
    ...Array.from({ length: 10 }, (_, index) => row("approval", index)),
    ...Array.from({ length: 10 }, (_, index) => row("system", index)),
    ...Array.from({ length: 5 }, (_, index) => row("mention", index)),
  ];
}

function counts(rows: ReadonlyArray<{ category: string }>) {
  return {
    all: rows.length,
    mentions: rows.filter((item) => item.category === "mention").length,
    approvals: rows.filter((item) => item.category === "approval").length,
    system: rows.filter((item) => item.category === "system").length,
  };
}

async function fulfillPage(route: Route, requests: URL[]) {
  const url = new URL(route.request().url());
  requests.push(url);
  const rows = rowsFor(url.searchParams.get("category"));
  const offset = Number(
    url.searchParams.get("cursor")?.replace("offset:", "") ?? 0,
  );
  const limit = Number(url.searchParams.get("limit") ?? 10);
  const page = rows.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  await route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      items: page,
      nextCursor: nextOffset < rows.length ? `offset:${nextOffset}` : null,
      unreadCount: rows.length,
      counts: counts(rows),
    }),
  });
}

async function openInbox(page: Page, locale: "en" | "ru") {
  if (locale === "ru") {
    await page.evaluate(() => localStorage.setItem("janosik-lang", "ru"));
  }
  await page.goto(new URL(`inbox?lng=${locale}`, appUrl).href);
  await expect(page.getByTestId("inbox-page")).toBeVisible();
  await expect(page.getByTestId("inbox-workspace-panel")).toBeVisible();
}

test("follows the cursor ten at a time and scrolls inside the panel", async ({
  page,
  board,
}) => {
  await board.open(page);
  const requests: URL[] = [];
  await page.route(/\/api\/v1\/users\/me\/notifications\?/, (route) =>
    fulfillPage(route, requests),
  );
  await page.route(/\/api\/v1\/invitations$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(
        Array.from({ length: 25 }, (_, index) => ({
          id: `invitation-${index}`,
          boardId: `board-${index}`,
          boardTitle: `Board ${index}`,
          role: "MEMBER",
          expiresAt: null,
          createdAt: Date.now() - index * 1_000,
          invitedByName: "Anna",
          invitedByEmail: "anna@example.com",
        })),
      ),
    });
  });

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await openInbox(page, "en");

    for (const tab of ["all", "mentions", "approvals", "system"] as const) {
      await page.getByTestId(`inbox-tab-${tab}`).click();
      await expect(page.getByTestId("inbox-tab-" + tab)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(page.getByTestId("inbox-row")).toHaveCount(10);

      const scroller = page.getByTestId("inbox-scroll");
      await expect
        .poll(() => scroller.evaluate((node) => node.scrollHeight))
        .toBeGreaterThan(await scroller.evaluate((node) => node.clientHeight));
      const tabsBefore = await page
        .getByTestId("inbox-tabs")
        .evaluate((node) => node.getBoundingClientRect().top);
      await scroller.hover();
      await page.mouse.wheel(0, 260);
      await expect
        .poll(() => scroller.evaluate((node) => node.scrollTop))
        .toBeGreaterThan(0);
      expect(
        Math.abs(
          (await page
            .getByTestId("inbox-tabs")
            .evaluate((node) => node.getBoundingClientRect().top)) - tabsBefore,
        ),
      ).toBeLessThanOrEqual(2);

      const beforeMore = requests.filter(
        (url) =>
          url.pathname === "/api/v1/users/me/notifications" &&
          (url.searchParams.get("category") ?? "all") ===
            (tab === "all" ? "all" : tab),
      ).length;
      await page.getByTestId("inbox-load-more").click();
      await expect(page.getByTestId("inbox-row")).toHaveCount(
        tab === "all" ? 20 : 15,
      );
      const pageRequests = requests.filter(
        (url) =>
          url.pathname === "/api/v1/users/me/notifications" &&
          (url.searchParams.get("category") ?? "all") ===
            (tab === "all" ? "all" : tab),
      );
      expect(pageRequests.length).toBeGreaterThan(beforeMore);
      expect(
        pageRequests.some(
          (url) =>
            url.searchParams.get("cursor") !== null &&
            url.searchParams.get("limit") === "10",
        ),
      ).toBe(true);
      await expect(page.getByTestId("inbox-load-more")).toHaveCount(
        tab === "all" ? 1 : 0,
      );
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
    }

    await page.getByTestId("inbox-tab-invitations").click();
    await expect(page.getByTestId("invitation-row")).toHaveCount(25);
    const invitations = page.getByTestId("inbox-scroll");
    await expect
      .poll(() => invitations.evaluate((node) => node.scrollHeight))
      .toBeGreaterThan(await invitations.evaluate((node) => node.clientHeight));
    const invitationsTabsTop = await page
      .getByTestId("inbox-tabs")
      .evaluate((node) => node.getBoundingClientRect().top);
    await invitations.hover();
    await page.mouse.wheel(0, 260);
    await expect
      .poll(() => invitations.evaluate((node) => node.scrollTop))
      .toBeGreaterThan(0);
    expect(
      Math.abs(
        (await page
          .getByTestId("inbox-tabs")
          .evaluate((node) => node.getBoundingClientRect().top)) -
          invitationsTabsTop,
      ),
    ).toBeLessThanOrEqual(2);
  }
});
