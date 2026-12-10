import { randomUUID } from "node:crypto";
import { test, expect } from "@/fixtures/role-browser.js";
import { memberRow, openMembers } from "@/helpers/collaboration.js";
import { appUrl } from "@/helpers/urls.js";

test.describe.configure({ mode: "default" });

for (const role of ["MEMBER", "VIEWER", "ADMIN"] as const) {
  test(`a ${role} sees the roster with the expected management controls`, async ({
    openRole,
  }) => {
    const owner = await openRole("OWNER");
    const partner = await openRole(role);
    const title = `Permission check ${randomUUID()}`;
    const created = await owner.api.post("/api/v1/boards", { data: { title } });
    expect(created.status()).toBe(201);
    const { id: boardId } = (await created.json()) as { id: string };
    const boardPath = `/api/v1/boards/${boardId}`;

    try {
      const invited = await owner.api.post(`${boardPath}/members`, {
        data: { email: partner.email, role },
      });
      expect(invited.status()).toBe(201);
      const pending = await partner.api.get("/api/v1/invitations");
      expect(pending.ok()).toBe(true);
      const invitations = (await pending.json()) as Array<{
        id: string;
        boardId: string;
      }>;
      const invitation = invitations.find((item) => item.boardId === boardId);
      expect(invitation).toBeDefined();
      const accepted = await partner.api.post(
        `/api/v1/invitations/${invitation!.id}/accept`,
      );
      expect(accepted.ok()).toBe(true);

      const boardUrl = new URL(`board/${boardId}`, appUrl).href;
      await owner.page.goto(boardUrl);
      await expect(owner.page.getByTestId("board-title")).toHaveText(title);
      await partner.page.goto(boardUrl);
      await expect(partner.page.getByTestId("board-title")).toHaveText(title);
      await partner.page.getByTestId("people-trigger").click();
      const shareItem = partner.page.getByRole("menuitem", { name: "Share" });
      if (role === "ADMIN") await expect(shareItem).toBeVisible();
      else await expect(shareItem).toHaveCount(0);
      await partner.page.keyboard.press("Escape");

      const roster = await openMembers(partner.page);
      await expect(memberRow(partner.page, owner.email)).toBeVisible();
      await expect(memberRow(partner.page, partner.email)).toBeVisible();
      const inviteButton = roster.getByTestId("board-members-invite");
      if (role === "ADMIN") {
        await expect(inviteButton).toBeVisible();
      } else {
        await expect(inviteButton).toHaveCount(0);
        await expect(roster.getByTestId("role-trigger")).toHaveCount(0);
        await expect(
          roster.getByRole("button", { name: /^Remove — / }),
        ).toHaveCount(0);
        const invite = await partner.api.post(`${boardPath}/members`, {
          data: { email: "someone@e2e.example", role: "MEMBER" },
        });
        expect(invite.status()).toBe(403);
        const share = await partner.api.post(`${boardPath}/shares`, {
          data: { mode: "live" },
        });
        expect(share.status()).toBe(403);
      }
    } finally {
      const archived = await owner.api.post(`${boardPath}/commands`, {
        data: {
          commandId: randomUUID(),
          action: { type: "ARCHIVE_BOARD", boardId, at: Date.now() },
        },
      });
      expect(archived.ok()).toBe(true);
    }
  });
}
