import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test, expect } from "@/fixtures/admin.js";
import type { BoardFixture } from "@/fixtures/board.js";
import { appLink, boardLink, signInAt } from "@/helpers/navigation.js";
import { instanceUrl } from "@/helpers/urls.js";
import {
  adminPath,
  confirmAction,
  createUserViaAdmin,
  expectAudit,
  expectToast,
  loginAsMaster,
  ownerCredentials,
} from "@/helpers/admin.js";

/**
 * Board detail (TASK-162.15 full): the meta/counter/roster/columns/labels
 * graph, member add/role/remove/owner transfer, and the destructive action
 * menu with a confirmation that Cancel leaves untouched.
 */

interface DetailMember {
  id: string;
  userId: string;
  userEmail: string;
  role: string;
}

async function membersOf(
  admin: import("@playwright/test").APIRequestContext,
  boardId: string,
): Promise<DetailMember[]> {
  const response = await admin.get(`/api/v1/admin/boards/${boardId}/meta`);
  expect(response.ok(), await response.text()).toBeTruthy();
  const body = (await response.json()) as { members: DetailMember[] };
  return body.members;
}

async function addAcceptedMember(
  board: BoardFixture,
  user: { email: string; password: string },
  role: "ADMIN" | "MEMBER" | "VIEWER",
  playwright: typeof import("playwright-core"),
) {
  const invited = await board.api.post(`/api/v1/boards/${board.id}/members`, {
    data: { email: user.email, role },
  });
  expect(invited.status(), await invited.text()).toBe(201);
  const client = await playwright.request.newContext({
    baseURL: instanceUrl,
  });
  const loginResponse = await client.post("/api/v1/auth/login", { data: user });
  expect(loginResponse.ok(), await loginResponse.text()).toBeTruthy();
  const { accessToken } = (await loginResponse.json()) as {
    accessToken: string;
  };
  await client.dispose();
  const api = await playwright.request.newContext({
    baseURL: instanceUrl,
    extraHTTPHeaders: { Authorization: `Bearer ${accessToken}` },
  });
  try {
    const invitations = await api.get("/api/v1/invitations");
    const list = (await invitations.json()) as Array<{
      id: string;
      boardId: string;
    }>;
    const invitation = list.find((item) => item.boardId === board.id);
    expect(invitation).toBeDefined();
    const accepted = await api.post(
      `/api/v1/invitations/${invitation!.id}/accept`,
    );
    expect(accepted.ok(), await accepted.text()).toBeTruthy();
  } finally {
    await api.dispose();
  }
}

test("B6: board detail shows meta, counters, members, columns and labels", async ({
  page,
  board,
}) => {
  const token = `detail-${Date.now()}`;
  const columnA = await board.column(`Column A ${token}`);
  await board.column(`Column B ${token}`);
  await board.card(columnA, `Card ${token}`);
  await board.label(`Label ${token}`, "green");
  await loginAsMaster(page, ownerCredentials());
  await page.goto(adminPath(`boards/${board.id}`), {
    waitUntil: "domcontentloaded",
  });

  await expect(page.getByTestId(`admin-id-${board.id}`)).toBeVisible();
  const meta = page.getByTestId("admin-board-detail-meta");
  await expect(meta).toContainText(board.email);
  await expect(meta).toContainText(/\d+/);
  const counters = page.getByTestId("admin-board-detail-counters");
  for (const label of [
    "Members",
    "Columns",
    "Cards",
    "Epics",
    "Labels",
    "Links",
    "Comments",
    "Files",
    "Commands",
    "Events",
  ]) {
    await expect(counters.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(
    page
      .getByTestId("admin-board-detail-columns")
      .getByText(`Column A ${token}`),
  ).toBeVisible();
  await expect(
    page.getByTestId("admin-board-detail-labels").getByText(`Label ${token}`),
  ).toBeVisible();
  await expect(
    page
      .getByTestId("admin-board-detail-members")
      .getByRole("link", { name: board.email, exact: true }),
  ).toBeVisible();
});

test("shows epic health and audits cleanup of a still-empty epic", async ({
  page,
  admin,
  board,
}) => {
  const backlog = await board.column("Backlog");
  const done = await board.column("Done");
  const healthy = randomUUID();
  const empty = randomUUID();
  const completed = randomUUID();
  for (const [position, [id, title]] of [
    [healthy, "Healthy epic"],
    [empty, "Empty epic"],
    [completed, "Completed epic"],
  ].entries()) {
    await board.command({
      type: "ADD_EPIC",
      epic: {
        id,
        title,
        position,
        color: "rose",
        status: "active",
        ownerId: board.userId,
        createdAt: 1,
        updatedAt: 1,
      },
    });
  }
  const finished = await board.card(done, "Finished task");
  const secondFinished = await board.card(done, "Another finished task");
  const open = await board.card(backlog, "Open task");
  const archived = await board.card(backlog, "Archived task");
  const late = await board.card(backlog, "Late task");
  for (const [epicId, cardId] of [
    [healthy, finished],
    [healthy, secondFinished],
    [completed, open],
    [empty, archived],
  ]) {
    await board.command({ type: "SET_CARD_EPIC", epicId, cardId });
  }
  await board.command({ type: "ARCHIVE_CARD", cardId: archived });
  await board.command({
    type: "SET_EPIC_STATUS",
    epicId: completed,
    status: "completed",
  });

  await loginAsMaster(page, ownerCredentials());
  await page.goto(adminPath("boards/" + board.id));
  const panel = page.getByTestId("admin-board-detail-epics");
  const row = (name: string) =>
    panel.getByRole("row").filter({ hasText: name });
  await expect(panel.getByRole("row")).toHaveCount(4);
  await expect(row("Healthy epic")).toContainText(board.email);
  await expect(row("Healthy epic")).toContainText("2/2 done · 0 open");
  await expect(row("Healthy epic")).toContainText("OK");
  await expect(row("Completed epic")).toContainText(
    "Completed with open cards",
  );
  await expect(row("Completed epic")).toContainText("0/1 done · 1 open");

  const cleanup = panel.getByRole("button", { name: "Delete empty epic" });
  await expect(cleanup).toHaveCount(1);
  await page.setViewportSize({ width: 1024, height: 768 });
  const epicTable = panel.getByTestId("admin-table-scroll");
  await expect
    .poll(() =>
      epicTable.evaluate((table) => table.scrollWidth - table.clientWidth),
    )
    .toBe(0);
  await cleanup.click();
  await board.command({ type: "SET_CARD_EPIC", epicId: empty, cardId: late });
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await expectToast(page, "The epic changed. Review its current state.");
  await expect(row("Empty epic")).toContainText("0/1 done · 1 open");
  await expect(cleanup).toHaveCount(0);

  await board.command({ type: "SET_CARD_EPIC", epicId: null, cardId: late });
  await page.reload();
  await cleanup.click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await expectToast(page, "Empty epic deleted");
  await expect(row("Empty epic")).toHaveCount(0);
  await expect(panel.getByRole("row")).toHaveCount(3);
  await expectAudit(admin, {
    action: "board.command",
    targetId: board.id,
    detailsText: "DELETE_EPIC",
  });
  await expectAudit(admin, {
    action: "board.command",
    targetId: board.id,
    detailsText: board.email,
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("janosik-theme", "dark"));
  await page.goto(adminPath("boards/" + board.id + "?lng=ru"));
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await expect(panel.getByRole("heading", { name: "Эпики" })).toBeVisible();
  await expect(panel.getByText("Готово 2 из 2, открыто 0")).toBeVisible();
  await expect(panel.locator("td.admin-epics-no-action")).toHaveCount(2);
  for (const cell of await panel.locator("td.admin-epics-no-action").all()) {
    await expect(cell).toBeHidden();
  }
  await expect(
    panel.getByText("Завершён с открытыми карточками"),
  ).toBeVisible();
  const axeSource = readFileSync(
    createRequire(import.meta.url).resolve("axe-core"),
    "utf8",
  );
  await page.evaluate(axeSource as unknown as () => void);
  const violations = await panel.evaluate(async (region) => {
    const { axe } = window as unknown as { axe: typeof import("axe-core") };
    const result = await axe.run(region, {
      runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"],
    });
    return result.violations.map(({ id, nodes }) => ({
      id,
      targets: nodes.map(({ target }) => target),
    }));
  });
  expect(violations).toEqual([]);
});

test("admin content and boards navigation keep the app base", async ({
  page,
  board,
}) => {
  const agents = appLink("agents");
  const agentsUrl = new URL(agents);
  await signInAt(page, board.user, agents);
  // The panel pins the background board in `workspaceBoard`; the app base is
  // the invariant this admin test guards.
  await expect(page).toHaveURL(
    (url) =>
      url.origin === agentsUrl.origin && url.pathname === agentsUrl.pathname,
  );
  await expect(page.getByTestId("agents-page")).toBeVisible();

  await loginAsMaster(page, ownerCredentials());
  const detail = adminPath(`boards/${board.id}`);
  const content = new URL(`${detail}/content`);
  content.searchParams.set("returnTo", `/admin/boards/${board.id}`);
  await page.goto(detail);
  const editContent = page.getByRole("link", { name: "Edit content" });
  await expect(editContent).toHaveAttribute(
    "href",
    content.pathname + content.search,
  );
  await editContent.click();
  await expect(page).toHaveURL(content.href);
  await expect(page.getByTestId("admin-new-column")).toBeVisible();

  await page.getByTestId("admin-global-search").click();
  await page.getByTestId("admin-command-action-boards").click();
  await expect(page).toHaveURL(boardLink(board.id));
});

test("B7: adding a member with VIEWER role creates the row", async ({
  page,
  admin,
  board,
}) => {
  const user = await createUserViaAdmin(admin, { verified: true });
  await loginAsMaster(page, ownerCredentials());
  await page.goto(adminPath(`boards/${board.id}`), {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("admin-board-add-member").click();
  const dialog = page.getByTestId("admin-add-member-dialog");
  await dialog.getByTestId("admin-add-member-email").fill(user.email);
  await dialog.getByTestId("admin-add-member-role").selectOption("VIEWER");
  await dialog.getByTestId("admin-add-member-submit").click();
  await expectToast(page, "Member added");

  const row = page
    .getByTestId("admin-board-detail-members")
    .getByRole("row")
    .filter({ hasText: user.email });
  await expect(row).toContainText("Viewer");
  await expectAudit(admin, {
    action: "board.member_added",
    targetId: board.id,
  });
});

test("B8: changing a member role updates the badge", async ({
  page,
  admin,
  board,
  playwright,
}) => {
  const user = await createUserViaAdmin(admin, {
    verified: true,
    password: "e2e-member-password-123",
  });
  await addAcceptedMember(
    board,
    { email: user.email, password: "e2e-member-password-123" },
    "MEMBER",
    playwright,
  );
  const member = (await membersOf(admin, board.id)).find(
    (entry) => entry.userEmail === user.email,
  );
  expect(member).toBeDefined();

  await loginAsMaster(page, ownerCredentials());
  await page.goto(adminPath(`boards/${board.id}`), {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId(`admin-member-actions-${member!.id}`).click();
  await page.getByRole("menuitem", { name: "ADMIN", exact: true }).click();
  await expectToast(page, "Role updated");

  const row = page
    .getByTestId("admin-board-detail-members")
    .getByRole("row")
    .filter({ hasText: user.email });
  await expect(row).toContainText("Admin");
  await expectAudit(admin, {
    action: "board.member_role_changed",
    targetId: board.id,
  });
});

test("B9: removing a member drops the row", async ({
  page,
  admin,
  board,
  playwright,
}) => {
  const user = await createUserViaAdmin(admin, {
    verified: true,
    password: "e2e-member-password-123",
  });
  await addAcceptedMember(
    board,
    { email: user.email, password: "e2e-member-password-123" },
    "MEMBER",
    playwright,
  );
  const member = (await membersOf(admin, board.id)).find(
    (entry) => entry.userEmail === user.email,
  );
  expect(member).toBeDefined();

  await loginAsMaster(page, ownerCredentials());
  await page.goto(adminPath(`boards/${board.id}`), {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId(`admin-member-actions-${member!.id}`).click();
  await page
    .getByRole("menuitem", { name: "Remove member", exact: true })
    .click();
  await expectToast(page, "Member removed");
  await expect(
    page
      .getByTestId("admin-board-detail-members")
      .getByRole("row")
      .filter({ hasText: user.email }),
  ).toHaveCount(0);
  await expectAudit(admin, {
    action: "board.member_removed",
    targetId: board.id,
  });
});

test("B10: transferring ownership demotes the old owner and other admins", async ({
  page,
  admin,
  board,
  playwright,
}) => {
  const next = await createUserViaAdmin(admin, {
    verified: true,
    password: "e2e-next-owner-123",
  });
  const otherAdmin = await createUserViaAdmin(admin, {
    verified: true,
    password: "e2e-other-admin-123",
  });
  await addAcceptedMember(
    board,
    { email: next.email, password: "e2e-next-owner-123" },
    "MEMBER",
    playwright,
  );
  await addAcceptedMember(
    board,
    { email: otherAdmin.email, password: "e2e-other-admin-123" },
    "ADMIN",
    playwright,
  );
  const nextMember = (await membersOf(admin, board.id)).find(
    (entry) => entry.userEmail === next.email,
  );
  expect(nextMember).toBeDefined();

  await loginAsMaster(page, ownerCredentials());
  await page.goto(adminPath(`boards/${board.id}`), {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId(`admin-member-actions-${nextMember!.id}`).click();
  await page.getByRole("menuitem", { name: "Make owner", exact: true }).click();
  await expectToast(page, "Ownership transferred");

  const nextRow = page
    .getByTestId("admin-board-detail-members")
    .getByRole("row")
    .filter({ hasText: next.email })
    .first();
  await expect(nextRow).toContainText("Admin");
  const oldOwnerRow = page
    .getByTestId("admin-board-detail-members")
    .getByRole("row")
    .filter({ hasText: board.email })
    .first();
  await expect(oldOwnerRow).toContainText("Member");
  const otherRow = page
    .getByTestId("admin-board-detail-members")
    .getByRole("row")
    .filter({ hasText: otherAdmin.email })
    .first();
  await expect(otherRow).toContainText("Member");

  await expectAudit(admin, {
    action: "board.owner_transferred",
    targetId: board.id,
  });
});

test("B15/ADM-X12: board detail archive is confirmed and delete ends in an error state", async ({
  page,
  admin,
  board,
}) => {
  await loginAsMaster(page, ownerCredentials());
  await page.goto(adminPath(`boards/${board.id}`), {
    waitUntil: "domcontentloaded",
  });
  const status = page.getByTestId("admin-board-status");
  await expect(status).toHaveText("Active");

  await page.getByTestId("admin-board-detail-actions").click();
  await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
  const confirm = page.getByTestId("admin-confirm-accept");
  await expect(confirm).toBeVisible();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect(status).toHaveText("Active");

  await page.getByTestId("admin-board-detail-actions").click();
  await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
  await confirmAction(page);
  await expect(status).toHaveText("Archived");

  await page.getByTestId("admin-board-detail-actions").click();
  await page.getByRole("menuitem", { name: "Restore", exact: true }).click();
  await expect(status).toHaveText("Active");

  await page.getByTestId("admin-board-detail-actions").click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await confirmAction(page);
  await expect(status).toHaveText("Deleted");

  await expectAudit(admin, { action: "board.archive", targetId: board.id });
  await expectAudit(admin, { action: "board.unarchive", targetId: board.id });
  await expectAudit(admin, { action: "board.delete", targetId: board.id });
});

test("toast top inset ignores below-fold tables on board and card detail", async ({
  page,
  board,
}) => {
  const column = await board.column("Inset column");
  const cardId = await board.card(column, "Inset card");
  await loginAsMaster(page, ownerCredentials());

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 768, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    for (const path of [`boards/${board.id}`, `cards/${cardId}`]) {
      await page.goto(adminPath(path), { waitUntil: "domcontentloaded" });
      await expect(page.locator("main").first()).toBeVisible();
      const state = await page.evaluate(() => {
        const base = Number.parseFloat(
          getComputedStyle(document.documentElement).getPropertyValue(
            "--janosik-toast-top-base",
          ),
        );
        const region = document.querySelector<HTMLElement>(
          ".janosik-toast-region",
        );
        return { base, top: region?.getBoundingClientRect().top ?? null };
      });
      // Chrome offset is clamped to innerHeight - 120 before the 8 px gap.
      expect(state.base).toBeLessThanOrEqual(viewport.height - 112);
      expect(state.top).not.toBeNull();
      expect(state.top!).toBeLessThan(viewport.height);
    }
  }
});
