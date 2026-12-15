import { randomUUID } from "node:crypto";

import { test, expect } from "@/fixtures/board.js";
import { login } from "@/fixtures/auth.js";
import { createAgentSession } from "@/helpers/agents.js";
import { openBoardMenu, openBoardSettings } from "@/helpers/header.js";
import { appUrl } from "@/helpers/urls.js";

/**
 * TASK-179.9 visual/a11y acceptance: custom combobox keyboard model, one
 * status badge with a centred mark, 44 px mobile actions, the 1024 sheet
 * starting below the real board header, focus trap/return, reduced motion,
 * no horizontal overflow and the Russian body-stack heading.
 */

async function openAgents(page: import("@playwright/test").Page) {
  await page.goto(new URL("agents", appUrl).href);
  await expect(page.getByTestId("agents-page")).toBeVisible();
}

async function openControl(page: import("@playwright/test").Page) {
  await page.getByTestId("agent-control-trigger").click();
  const dialog = page.getByTestId("agent-control-dialog");
  // The Suspense fallback has the same dialog ID. Wait for the real
  // panel before measuring its position or checking its keyboard model.
  // A trial click waits for the tab to be visible, stable after the
  // slide-in and able to receive events without switching tabs.
  await dialog.getByTestId("agent-runs-tab").click({ trial: true });
  return dialog;
}

async function triggerBox(
  page: import("@playwright/test").Page,
  testId: string,
) {
  const box = await page.getByTestId(testId).boundingBox();
  expect(box).not.toBeNull();
  return box!;
}

test("board-scope combobox follows the ARIA keyboard model", async ({
  page,
  board,
}) => {
  await board.open(page);
  await openAgents(page);
  // `/agents` sits in the shared panel now, so the toolbar board filter is
  // the same BoardScopeSelect instead of the old standalone header scope.
  const scope = page.getByTestId("agents-filter-board");
  await scope.focus();

  await page.keyboard.press("ArrowDown");
  await expect(scope).toHaveAttribute("aria-expanded", "true");
  const listbox = page.getByTestId("agents-filter-board-listbox");
  await expect(listbox).toBeVisible();
  const listboxBg = await listbox.evaluate(
    (node) => getComputedStyle(node).backgroundColor,
  );
  expect(listboxBg).not.toContain("rgba(0, 0, 0, 0)");

  const firstActive = await scope.getAttribute("aria-activedescendant");
  expect(firstActive).toBeTruthy();
  await page.keyboard.press("End");
  const lastActive = await scope.getAttribute("aria-activedescendant");
  expect(lastActive).toBeTruthy();
  expect(lastActive).not.toBe(firstActive);
  await page.keyboard.press("Home");
  expect(await scope.getAttribute("aria-activedescendant")).toBe(firstActive);

  await page.keyboard.press("Escape");
  await expect(scope).toHaveAttribute("aria-expanded", "false");
  await expect(scope).toBeFocused();
});

test("one status badge keeps the mark and label on the same centre", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  const column = await board.column("Todo");
  const card = await board.card(column, "Badge probe");
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "Badge agent",
    sessionName: "Badge session",
    currentCardId: card,
  });
  try {
    await board.open(page);
    await openAgents(page);
    await page.getByTestId("agents-section-sessions").click();
    const row = page.getByTestId(`agent-session-row-${agent.session.id}`);
    await expect(row).toBeVisible();
    const badge = row.locator('[data-testid^="agent-status-"]').first();
    // Polling can replace the row while Playwright holds a handle, and a
    // detached node measures 0×0. Re-query and measure atomically, retrying
    // until the rendered badge is stable.
    await expect(async () => {
      const metrics = await badge.evaluate((node) => {
        const mark = node.querySelector("[aria-hidden]");
        const label = node.lastElementChild;
        const rowRect = node.getBoundingClientRect();
        const markRect = mark?.getBoundingClientRect();
        const labelRect = label?.getBoundingClientRect();
        return {
          height: rowRect.height,
          rowCenter: rowRect.top + rowRect.height / 2,
          markCenter: markRect ? markRect.top + markRect.height / 2 : null,
          labelCenter: labelRect ? labelRect.top + labelRect.height / 2 : null,
        };
      });
      expect(metrics.height).toBe(22);
      expect(metrics.markCenter).not.toBeNull();
      expect(metrics.labelCenter).not.toBeNull();
      expect(Math.abs(metrics.markCenter! - metrics.rowCenter)).toBeLessThan(1);
      expect(Math.abs(metrics.labelCenter! - metrics.rowCenter)).toBeLessThan(
        1,
      );
    }).toPass({ timeout: 10_000 });
  } finally {
    await agent.dispose();
  }
});

test("board header keeps the title and Agents action usable at tablet widths", async ({
  page,
  board,
}) => {
  await board.open(page);
  for (const width of [390, 719, 720, 721, 768, 800, 900, 1023, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(120);

    const header = page.locator("header").first();
    await expect(header).toBeVisible();
    await expect(page.getByTestId("agent-control-trigger")).toBeVisible();

    const layout = await page.evaluate(() => {
      const headerEl = document.querySelector("header")!;
      const title = headerEl.querySelector("h1");
      const agent = document.querySelector<HTMLElement>(
        '[data-testid="agent-control-trigger"]',
      );
      const titleRect = title?.getBoundingClientRect();
      const agentRect = agent?.getBoundingClientRect();
      const point = agentRect
        ? {
            x: agentRect.left + agentRect.width / 2,
            y: agentRect.top + agentRect.height / 2,
          }
        : null;
      const hit = point ? document.elementFromPoint(point.x, point.y) : null;
      return {
        headerOverflow: headerEl.scrollWidth - headerEl.clientWidth,
        title: title?.textContent?.trim() ?? "",
        titleRight: titleRect?.right ?? null,
        titleWidth: titleRect?.width ?? 0,
        agentLeft: agentRect?.left ?? null,
        agentWidth: agentRect?.width ?? 0,
        agentHeight: agentRect?.height ?? 0,
        hitInsideAgent:
          agent !== null && hit !== null ? agent.contains(hit) : false,
      };
    });

    expect(layout.headerOverflow).toBeLessThanOrEqual(0);
    expect(layout.title).not.toBe("");
    expect(layout.titleWidth).toBeGreaterThan(0);
    expect(layout.hitInsideAgent).toBe(true);
    expect(layout.titleRight).not.toBeNull();
    expect(layout.agentLeft).not.toBeNull();
    expect(layout.titleRight!).toBeLessThanOrEqual(layout.agentLeft! + 1);
    if (width <= 720) expect(layout.agentHeight).toBeGreaterThanOrEqual(44);
    // Settings lives in the Board menu now; the menu entry is the control
    // that must stay reachable at every width.
    await expect(page.getByTestId("board-menu-trigger")).toBeVisible();

    if (width === 390) {
      await expect(
        page.getByRole("button", { name: "Switch board" }),
      ).toBeVisible();
      expect(layout.agentHeight).toBeGreaterThanOrEqual(44);
    }
    // Scoped to the header: the board toolbar's compact-search trigger
    // (JC-130) is named "Expand search" and deliberately stays visible on
    // phones, so an unscoped name match would pick it up.
    const search = page
      .locator("header")
      .first()
      .getByRole("button", { name: "Search" });
    if (width === 721) {
      await expect(
        page.getByRole("button", { name: "Switch board" }),
      ).toBeVisible();
    }
    if (width < 721) {
      await expect(search).toBeHidden();
      await expect(page.getByText("Search")).toBeHidden();
    } else {
      // The icon-only entry stays pointer-reachable on touch tablets; the
      // label waits for 1024.
      await expect(search).toBeVisible();
      if (width < 1024) {
        await expect(page.getByText("Search")).toBeHidden();
      } else {
        await expect(page.getByText("Search")).toBeVisible();
      }
    }
  }
});

test("a long board title keeps every header control hittable at 640–768", async ({
  page,
  board,
}) => {
  // The fixture's title is 42 characters: the old non-shrinking title kept
  // its intrinsic width and pushed People/Agents under the right cluster.
  expect(board.title.length).toBeGreaterThanOrEqual(40);
  await board.open(page);

  const undo = page.getByRole("button", { name: "Undo" });
  const redo = page.getByRole("button", { name: "Redo" });
  // Two UI actions, then undo one: both history controls are enabled, so
  // their centre hit-test exercises a real target rather than a disabled
  // button's pointer-events:none wrapper.
  for (const name of ["Header probe one", "Header probe two"]) {
    await page.getByRole("button", { name: "Add column", exact: true }).click();
    await page.locator('[name="column-create"]').fill(name);
    await page.locator('[name="column-create"]').press("Enter");
    await expect(page.getByRole("group", { name, exact: true })).toBeVisible();
  }
  await undo.click();
  await page.mouse.move(0, 0);
  await expect(undo).toBeEnabled();
  await expect(redo).toBeEnabled();
  // Scoped to the header: the board toolbar's compact-search trigger
  // (JC-130) is named "Expand search" and deliberately stays visible at
  // narrow container widths, so an unscoped name match would pick it up.
  const search = page
    .locator("header")
    .first()
    .getByRole("button", { name: "Search" });
  const people = page.getByTestId("people-trigger");
  const agents = page.getByTestId("agent-control-trigger");
  const boardMenu = page.getByTestId("board-menu-trigger");
  const account = page.getByTestId("account-trigger");

  for (const width of [640, 700, 721, 768, 800]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(120);

    const headerOverflow = await page
      .locator("header")
      .first()
      .evaluate((header) => header.scrollWidth - header.clientWidth);
    expect(headerOverflow, `header overflow at ${width}`).toBeLessThanOrEqual(
      0,
    );

    const layout = await page.evaluate(() => {
      const title = document.querySelector("header h1");
      const agent = document.querySelector<HTMLElement>(
        '[data-testid="agent-control-trigger"]',
      );
      return {
        titleRight: title?.getBoundingClientRect().right ?? null,
        agentLeft: agent?.getBoundingClientRect().left ?? null,
      };
    });
    expect(layout.titleRight).not.toBeNull();
    expect(layout.agentLeft).not.toBeNull();
    expect(layout.titleRight!).toBeLessThanOrEqual(layout.agentLeft! + 1);

    const expectHittable = async (
      label: string,
      control: import("@playwright/test").Locator,
    ) => {
      await expect(control, `${label} at ${width}`).toBeVisible();
      const hitInside = await control.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return hit !== null && element.contains(hit);
      });
      expect(hitInside, `${label} centre hit-test at ${width}`).toBe(true);
      const box = await control.boundingBox();
      expect(box, `${label} box at ${width}`).not.toBeNull();
      expect(box!.x, `${label} left edge at ${width}`).toBeGreaterThanOrEqual(
        -0.5,
      );
      expect(
        box!.x + box!.width,
        `${label} right edge at ${width}`,
      ).toBeLessThanOrEqual(width + 0.5);
    };

    for (const [label, control] of [
      ["Undo", undo],
      ["Redo", redo],
      ["People", people],
      ["Agents", agents],
      ["Board menu", boardMenu],
      ["Account", account],
    ] as const) {
      await expectHittable(label, control);
    }
    if (width >= 721) {
      await expectHittable("Search", search);
    } else {
      // Phones keep search behind ⌘K.
      await expect(search).toBeHidden();
    }
  }
});

test("header gutters stay route-appropriate", async ({ page, createUser }) => {
  const user = await createUser();
  await login(page, user);
  await expect(page.getByTestId("account-trigger")).toBeVisible();

  const header = page.locator("header").first();

  // Non-board app shell keeps the original 24 px tablet gutters.
  await page.setViewportSize({ width: 768, height: 900 });
  await page.goto(appUrl);
  await expect(page.locator("html")).toHaveClass(/__janosik-ready/);
  await expect(header).toBeVisible();
  await expect(header).toHaveCSS("padding-left", "24px");
  await expect(header).toHaveCSS("padding-right", "24px");

  // The agents shell keeps its explicit 14 px edge at desktop width.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(new URL("agents", appUrl).href);
  await expect(page.locator("html")).toHaveClass(/__janosik-ready/);
  await expect(page.getByTestId("agents-page")).toBeVisible();
  await expect(header).toHaveCSS("padding-left", "14px");
  await expect(header).toHaveCSS("padding-right", "14px");
});

test("a realistic board title keeps its full name with search visible", async ({
  page,
  board,
}) => {
  // Long enough to be a real demo name (~225 px), unlike the fixture's
  // 42-character UUID title that always truncates by design. The owner
  // accepts visual ellipsis at 768/800 to keep search pointer-reachable.
  const timeline = "Janosik core — header work";
  await board.command({ type: "RENAME_BOARD", title: timeline });
  await board.open(page);

  for (const width of [768, 800]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(120);

    const layout = await page.evaluate(() => {
      const header = document.querySelector("header")!;
      const title = header.querySelector<HTMLElement>("h1")!;
      const agent = document.querySelector<HTMLElement>(
        '[data-testid="agent-control-trigger"]',
      )!;
      const rect = title.getBoundingClientRect();
      return {
        titleWidth: rect.width,
        headerOverflow: header.scrollWidth - header.clientWidth,
        titleRight: rect.right,
        agentLeft: agent.getBoundingClientRect().left,
      };
    });

    expect(layout.titleWidth, `title width at ${width}`).toBeGreaterThan(0);
    expect(layout.headerOverflow).toBeLessThanOrEqual(0);
    expect(layout.titleRight).toBeLessThanOrEqual(layout.agentLeft + 1);
    // Ellipsis is allowed, but the full name must remain available to the
    // pointer (title attribute) and assistive tech (heading name).
    await expect(page.getByTestId("board-title")).toHaveAttribute(
      "title",
      new RegExp(timeline),
    );
    await expect(page.getByTestId("board-title")).toHaveText(timeline);
    await expect(page.getByRole("heading", { name: timeline })).toBeVisible();

    // Search stays available at the tablet widths.
    const search = page.getByRole("button", { name: "Search" });
    await expect(search).toBeVisible();
    const hitInsideSearch = await search.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      return hit !== null && element.contains(hit);
    });
    expect(hitInsideSearch, `search hit-test at ${width}`).toBe(true);
  }
});

test("desktop title keeps the switcher beside it and hover only on the text", async ({
  page,
  board,
}) => {
  await board.open(page);
  const title = page.getByTestId("board-title");
  const pencil = page.getByTestId("board-rename");

  for (const width of [1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(120);

    const layout = await page.evaluate(() => {
      const heading = document.querySelector<HTMLElement>(
        '[data-testid="board-title"]',
      )!;
      const wrapper = heading.parentElement!;
      const switcher = document.querySelector<HTMLElement>(
        'button[aria-label="Switch board"]',
      )!;
      return {
        titleRight: heading.getBoundingClientRect().right,
        wrapperRight: wrapper.getBoundingClientRect().right,
        switcherLeft: switcher.getBoundingClientRect().left,
        headerOverflow:
          document.querySelector("header")!.scrollWidth -
          document.querySelector("header")!.clientWidth,
      };
    });

    // Shrink-only title: no empty hover strip between title and switcher.
    expect(layout.headerOverflow).toBeLessThanOrEqual(0);
    expect(layout.wrapperRight - layout.titleRight).toBeLessThanOrEqual(8);
    expect(layout.switcherLeft - layout.titleRight).toBeLessThanOrEqual(40);

    await page.mouse.move(0, 0);
    await expect(pencil).toHaveCSS("opacity", "0");
    await title.hover();
    await expect(pencil).toHaveCSS("opacity", "0.8");

    // A point that used to sit inside the grown wrapper (80 px right of the
    // capped title) must not reveal the rename pencil.
    const box = await title.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width + 80, box!.y + box!.height / 2);
    await expect(pencil).toHaveCSS("opacity", "0");
  }
});

test("1024 sheet starts below the real board header", async ({
  page,
  board,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await board.open(page);
  const header = await page.locator("header").first().boundingBox();
  expect(header).not.toBeNull();
  const dialog = await openControl(page);
  await expect(async () => {
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(header!.y + header!.height - 1);
    expect(box!.y + box!.height).toBeLessThanOrEqual(768);
    expect(box!.width).toBeLessThanOrEqual(1024);
  }).toPass({ timeout: 5000 });
});

test("390 keeps every primary action at 44 px and traps/returns focus", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  const column = await board.column("Todo");
  const card = await board.card(column, "Touch target probe");
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "Touch agent",
    sessionName: "Touch session",
    currentCardId: card,
  });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await board.open(page);
    const dialog = await openControl(page);
    const close = dialog.getByRole("button", { name: "Close" }).first();
    const closeBox = await close.boundingBox();
    expect(closeBox!.width).toBeGreaterThanOrEqual(44);
    expect(closeBox!.height).toBeGreaterThanOrEqual(44);

    for (const tab of await dialog.getByRole("tab").all()) {
      const box = await tab.boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }

    for (const filter of await dialog
      .locator('[data-testid^="approval-filter-"]')
      .all()) {
      const box = await filter.boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }

    await dialog.getByTestId("agent-pause-tab").click();
    for (const testId of [
      "agent-live-refresh",
      "live-status-pause",
      "agent-session-pause",
      "agent-session-end",
    ]) {
      const box = await triggerBox(page, testId);
      expect(box.height, testId).toBeGreaterThanOrEqual(44);
      expect(box.width, testId).toBeGreaterThanOrEqual(44);
    }

    // The prototype stacks the Live actions under the copy at 390; the copy
    // must keep a readable column instead of being squeezed between the icon
    // and the action cluster.
    const liveCard = await triggerBox(page, "live-status-card");
    const liveCopy = await page
      .locator('[data-testid="live-status-card"] .live-status-main')
      .boundingBox();
    const liveActions = await page
      .locator('[data-testid="live-status-card"] .live-status-actions')
      .boundingBox();
    expect(liveCopy).not.toBeNull();
    expect(liveActions).not.toBeNull();
    expect(liveCopy!.width).toBeGreaterThan(160);
    expect(liveActions!.y).toBeGreaterThanOrEqual(
      liveCopy!.y + liveCopy!.height - 1,
    );
    expect(liveCard.width).toBeLessThanOrEqual(390);

    await page.getByTestId("agent-session-end").click();
    await page.waitForTimeout(250);
    for (const testId of ["agent-action-cancel", "agent-action-confirm"]) {
      const box = await triggerBox(page, testId);
      expect(box.height, testId).toBeGreaterThanOrEqual(44);
    }
    await page.getByTestId("agent-action-cancel").click();
    await expect(page.getByTestId("agent-action-cancel")).toBeHidden();
    await page.waitForTimeout(300);
    await expect(page.getByTestId("agent-session-end")).toBeFocused();
    expect(
      await page.evaluate(() => {
        const active = document.activeElement;
        const modal = document.querySelector(
          '[data-testid="agent-control-dialog"]',
        );
        return active !== null && modal !== null && modal.contains(active);
      }),
    ).toBe(true);

    // Focus stays inside the modal while tabbing.
    for (let index = 0; index < 12; index += 1) {
      await page.keyboard.press("Tab");
      const inside = await page.evaluate(() => {
        const active = document.activeElement;
        const modal = document.querySelector(
          '[data-testid="agent-control-dialog"]',
        );
        return active !== null && modal !== null && modal.contains(active);
      });
      expect(inside).toBe(true);
    }

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId("agent-control-trigger")).toBeFocused();
  } finally {
    await agent.dispose();
  }
});

test("390 board settings primary actions stay at 44 px", async ({
  page,
  board,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await board.open(page);
  // The dialog is full-screen on a phone and must keep 44 px actions.
  const dialog = await openBoardSettings(page);
  await page.getByTestId("board-settings-agents").click();
  await expect(page.getByTestId("agents-automation-footer")).toBeVisible();
  await page.waitForTimeout(250);
  for (const testId of ["agent-policy-save", "agents-automation-discard"]) {
    const box = await triggerBox(page, testId);
    expect(box.height, testId).toBeGreaterThanOrEqual(44);
  }
  const close = await triggerBox(page, "workflow-close");
  expect(close.width).toBeGreaterThanOrEqual(44);
  expect(close.height).toBeGreaterThanOrEqual(44);
  await expect(dialog).toBeVisible();
});

test("no horizontal overflow at 1440/1024/390", async ({ page, board }) => {
  await board.open(page);
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await openAgents(page);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    const refresh = await triggerBox(page, "agents-refresh");
    if (viewport.width === 390) {
      expect(refresh.height).toBeGreaterThanOrEqual(44);
    }
    const scope = await triggerBox(page, "agents-filter-board");
    if (viewport.width === 390) {
      expect(scope.height).toBeGreaterThanOrEqual(44);
    }
  }
});

test("reduced motion stops the refresh spinner", async ({ page, board }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await board.open(page);
  await openAgents(page);
  const animation = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.className = "animate-spin";
    document.body.append(probe);
    const name = getComputedStyle(probe).animationName;
    probe.remove();
    return name;
  });
  expect(animation).toBe("none");
});

test("status badge contrast keeps AA except the approved warning hue", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  const column = await board.column("Todo");
  const card = await board.card(column, "Contrast probe");
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "Contrast agent",
    sessionName: "Contrast session",
    currentCardId: card,
  });
  try {
    await board.open(page);
    await openAgents(page);
    await page.getByTestId("agents-section-sessions").click();
    await expect(
      page.getByTestId(`agent-session-row-${agent.session.id}`),
    ).toBeVisible();

    for (const theme of ["dark", "light"] as const) {
      await page.evaluate((mode) => {
        localStorage.removeItem("vortex-theme");
        localStorage.setItem("janosik-theme", mode);
      }, theme);
      await page.reload();
      await expect(page.getByTestId("agents-page")).toBeVisible();
      await expect(page.locator("html")).toHaveClass(
        new RegExp(`(^|\\s)${theme}(\\s|$)`),
      );
      await page.getByTestId("agents-section-sessions").click();
      const badge = page.locator('[data-testid^="agent-status-"]').first();
      await expect(badge).toBeVisible();
      const ratio = await badge.evaluate((node) => {
        const canvas = document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext("2d");
        if (context === null) throw new Error("2d canvas unavailable");
        const pixel = (color: string): [number, number, number] => {
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
          return [r, g, b];
        };
        const channel = (value: number): number => {
          const x = value / 255;
          return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
        };
        const luminance = ([r, g, b]: [number, number, number]): number =>
          0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);

        // Paint every ancestor background outermost → innermost onto one
        // canvas pixel. Canvas understands oklab()/color-mix() output, unlike
        // a hand-written rgb() parser.
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, 1, 1);
        const layers: string[] = [];
        for (
          let element: Element | null = node;
          element !== null;
          element = element.parentElement
        ) {
          const color = getComputedStyle(element).backgroundColor;
          if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent") {
            layers.push(color);
          }
        }
        for (const color of layers.reverse()) {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
        }
        const background = [...context.getImageData(0, 0, 1, 1).data].slice(
          0,
          3,
        ) as [number, number, number];
        const foreground = pixel(getComputedStyle(node).color);
        const a = luminance(foreground);
        const b = luminance(background);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      });
      expect(ratio, theme).toBeGreaterThanOrEqual(4.5);

      // The palette itself must clear AA on the real 6/10/12/15% status
      // tints over both the surface and the page background. The warning tone
      // is the explicit user-approved exception: it uses the mockup's raw
      // --warning instead of an AA shade (TASK-179 follow-up).
      const toneRatios = await page.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        const parseHex = (value: string): [number, number, number] => {
          const hex = value.trim().replace("#", "");
          return [
            parseInt(hex.slice(0, 2), 16),
            parseInt(hex.slice(2, 4), 16),
            parseInt(hex.slice(4, 6), 16),
          ];
        };
        const channel = (value: number): number => {
          const x = value / 255;
          return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
        };
        const luminance = ([r, g, b]: [number, number, number]): number =>
          0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
        const ratio = (
          foreground: [number, number, number],
          background: [number, number, number],
        ): number => {
          const a = luminance(foreground);
          const b = luminance(background);
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        };
        const result: Record<string, number> = {};
        const bases = [
          parseHex(root.getPropertyValue("--surface")),
          parseHex(root.getPropertyValue("--background")),
        ];
        for (const tone of ["success", "warning", "danger", "primary"]) {
          const fg = parseHex(root.getPropertyValue(`--agent-tone-${tone}`));
          const tintColor = parseHex(root.getPropertyValue(`--${tone}`));
          let minimum = Number.POSITIVE_INFINITY;
          for (const base of bases) {
            for (const alpha of [0.06, 0.1, 0.12, 0.15]) {
              const tint = tintColor.map((value, index) =>
                Math.round(value * alpha + base[index] * (1 - alpha)),
              ) as [number, number, number];
              minimum = Math.min(minimum, ratio(fg, tint));
            }
          }
          result[tone] = minimum;
        }
        return result;
      });
      for (const [tone, toneRatio] of Object.entries(toneRatios)) {
        if (tone === "warning") {
          // User decision (TASK-179 follow-up): the agent surfaces use the
          // mockup's raw --warning (#d97706 light / #f59e0b dark) instead of
          // the earlier AA shades, explicitly accepting the contrast drop.
          // Keep a documented floor and require the raw hue below.
          expect(toneRatio, `${theme} warning`).toBeGreaterThanOrEqual(2);
          continue;
        }
        expect(toneRatio, `${theme} ${tone}`).toBeGreaterThanOrEqual(4.5);
      }
      const warningHue = await page.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        return {
          tone: root.getPropertyValue("--agent-tone-warning").trim(),
          raw: root.getPropertyValue("--warning").trim(),
        };
      });
      expect(warningHue.tone, theme).toBe(warningHue.raw);
    }
  } finally {
    await agent.dispose();
  }
});

test("a combobox inside the modal is clickable and Escape closes only the listbox", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  // Runs filters intentionally do not render when the board has no runs at
  // all, so this fixture needs one real applied run before the toolbar exists.
  const column = await board.column("Todo");
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "Combobox agent",
    sessionName: "Combobox session",
  });
  try {
    const run = await agent.api.post(
      `/api/v1/boards/${board.id}/commands/batch`,
      {
        headers: { "X-Agent-Session": agent.session.id },
        data: {
          commands: [
            {
              commandId: randomUUID(),
              action: {
                type: "ADD_CARD",
                boardId: board.id,
                columnId: column,
                newCardId: randomUUID(),
                title: "Combobox run",
                at: Date.now(),
              },
            },
          ],
        },
      },
    );
    expect(run.status(), await run.text()).toBe(200);
  } finally {
    await agent.dispose();
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await board.open(page);
  const dialog = await openControl(page);
  await dialog.getByTestId("agent-runs-tab").click();
  const trigger = page.getByTestId("run-filter-status");
  await trigger.click();
  await expect(page.getByTestId("run-filter-status-listbox")).toBeVisible();
  await page.getByTestId("run-filter-status-option-applied").click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(dialog).toBeVisible();

  await trigger.click();
  await expect(page.getByTestId("run-filter-status-listbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("run-filter-status-listbox")).toBeHidden();
  await expect(dialog).toBeVisible();
});

test("Russian headings use the body stack, English keeps Space Grotesk", async ({
  page,
  board,
}) => {
  await board.open(page);
  await openAgents(page);
  const english = await page
    .locator(".font-agent-display")
    .first()
    .evaluate((node) => getComputedStyle(node).fontFamily);
  expect(english).toContain("Space Grotesk");

  await page.goto(new URL("agents?lng=ru", appUrl).href);
  await expect(page.getByTestId("agents-page")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ru");
  const russian = await page
    .locator(".font-agent-display")
    .first()
    .evaluate((node) => getComputedStyle(node).fontFamily);
  expect(russian).not.toContain("Space Grotesk");
});

test.describe("Agent policy panel", () => {
  test.use({ hasTouch: true });
  for (const [language, theme, width] of [
    ["ru", "light", 1440],
    ["en", "dark", 1440],
    ["ru", "dark", 320],
    ["en", "light", 390],
  ] as const) {
    test(`policy panel fits ${language} ${theme} at ${width}px`, async ({
      page,
      board,
    }) => {
      await page.setViewportSize({ width, height: width < 600 ? 740 : 900 });
      await board.open(page);
      await page.evaluate(
        (mode) => localStorage.setItem("janosik-theme", mode),
        theme,
      );
      const url = new URL(page.url());
      url.searchParams.set("lng", language);
      await page.goto(url.href);
      await expect(page.locator("html")).toHaveAttribute("lang", language);
      await expect(page.locator("html")).toHaveClass(
        new RegExp(`\\b${theme}\\b`),
      );
      await openBoardMenu(page);
      await page
        .getByRole("menuitem", { name: /Board settings|Настройки доски/i })
        .click();
      await page.getByTestId("board-settings-agents").tap();
      const guide = page.getByTestId("agent-policy-triggers-guide");
      await expect(guide).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const description = await guide
        .locator("b")
        .evaluate(
          (el) =>
            el.parentElement!.clientWidth /
            el.closest("[data-testid]")!.clientWidth,
        );
      expect.soft(description).toBeGreaterThan(0.65);
      const commands = page.getByTestId("agent-policy-max-commands");
      await commands.fill("100");
      expect
        .soft(await commands.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(1);
      const keys = page.getByTestId("agents-automation-show-keys");
      await keys.focus();
      await keys.press("Enter");
      const list = page.getByTestId("agent-policy-require-list");
      await expect(list.locator("code").first()).toBeVisible();
      const overflow = await list
        .locator("span, code")
        .evaluateAll((nodes) =>
          nodes
            .filter(
              (el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1,
            )
            .map((el) => el.textContent),
        );
      expect.soft(overflow).toEqual([]);
      for (const id of [
        "agents-automation-scroll",
        "agents-automation-footer",
      ]) {
        expect
          .soft(
            await page
              .getByTestId(id)
              .evaluate((el) => el.scrollWidth - el.clientWidth),
          )
          .toBeLessThanOrEqual(1);
      }
      const save = await triggerBox(page, "agent-policy-save");
      expect(save.x + save.width).toBeLessThanOrEqual(width);
      await page.getByTestId("agent-policy-change-destructive").tap();
      await expect(
        page
          .getByTestId("agent-policy-destructive-mode")
          .getByRole("radio", { checked: true }),
      ).toBeFocused();
    });
  }
});
