import type { Prisma } from "@prisma/client";
import {
  cancelInvitationMail,
  invitationExpiryLabel,
  invitationInboxUrl,
  invitationMailId,
  stageInvitationMail,
  type InvitationMailRecipient,
} from "./invitation-mail";

const recipient: InvitationMailRecipient = {
  id: "u-invitee",
  email: "invitee@example.com",
  emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
  disabledAt: null,
  locale: "en",
};

const invitation = {
  id: "m-1",
  boardId: "b-1",
  userId: recipient.id,
  role: "VIEWER" as const,
  expiresAt: new Date("2030-01-01T00:00:00.000Z"),
};

function txMock() {
  const updateMany = jest.fn().mockResolvedValue({ count: 0 });
  const createMany = jest.fn().mockResolvedValue({ count: 1 });
  return {
    updateMany,
    createMany,
    tx: {
      notificationMail: { updateMany, createMany },
    } as unknown as Prisma.TransactionClient,
  };
}

describe("invitationMailId (INBOX-10)", () => {
  it("is deterministic for one invitation identity", () => {
    expect(invitationMailId("m-1", "VIEWER", invitation.expiresAt)).toBe(
      invitationMailId("m-1", "VIEWER", invitation.expiresAt),
    );
  });

  it("changes with a new invitation row, role or VIEWER expiry", () => {
    const base = invitationMailId("m-1", "VIEWER", invitation.expiresAt);
    expect(invitationMailId("m-2", "VIEWER", invitation.expiresAt)).not.toBe(
      base,
    );
    expect(invitationMailId("m-1", "MEMBER", null)).not.toBe(base);
    expect(
      invitationMailId("m-1", "VIEWER", new Date("2031-01-01T00:00:00.000Z")),
    ).not.toBe(base);
  });
});

describe("invitation letter staging (INBOX-10)", () => {
  it("skips an unverified account without touching the outbox", async () => {
    const { tx, updateMany, createMany } = txMock();
    await expect(
      stageInvitationMail(tx, {
        invitation,
        boardTitle: "Launch",
        inviter: { displayName: "Alice", email: "alice@example.com" },
        recipient: { ...recipient, emailVerifiedAt: null },
      }),
    ).resolves.toBeNull();
    expect(updateMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });

  it("skips a disabled account without touching the outbox", async () => {
    const { tx, updateMany, createMany } = txMock();
    await expect(
      stageInvitationMail(tx, {
        invitation,
        boardTitle: "Launch",
        inviter: { displayName: "Alice", email: "alice@example.com" },
        recipient: { ...recipient, disabledAt: new Date() },
      }),
    ).resolves.toBeNull();
    expect(updateMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });

  it("stages one EN letter with board, inviter, role, expiry and the inbox link", async () => {
    const { tx, updateMany, createMany } = txMock();
    const id = await stageInvitationMail(tx, {
      invitation,
      boardTitle: "Launch",
      inviter: { displayName: "Alice", email: "alice@example.com" },
      recipient,
    });

    expect(id).toBe(invitationMailId("m-1", "VIEWER", invitation.expiresAt));
    expect(updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        kind: "invitation",
        userId: recipient.id,
        boardIds: { has: invitation.boardId },
        finishedAt: null,
        id: { not: id },
      }),
      data: expect.objectContaining({ finishedAt: expect.any(Date) }),
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          id,
          kind: "invitation",
          userId: recipient.id,
          boardIds: [invitation.boardId],
          message: expect.objectContaining({
            to: recipient.email,
            subject: expect.stringContaining("Launch"),
            text: expect.stringContaining("Alice"),
            html: expect.stringContaining("inbox?tab=invitations"),
          }),
        }),
      ],
      skipDuplicates: true,
    });
    const message = createMany.mock.calls[0]![0].data[0].message as {
      text: string;
      html: string;
    };
    expect(message.text).toContain("Viewer");
    expect(message.text).toContain("Viewer access expires");
    expect(message.text).toContain("inbox?tab=invitations");
    expect(message.text).not.toMatch(/token=|invite=|accept=/i);
    expect(message.html).not.toMatch(/token=|invite=|accept=/i);
  });

  it("uses the recipient's RU locale and omits an expiry for a member", async () => {
    const { tx, createMany } = txMock();
    await stageInvitationMail(tx, {
      invitation: { ...invitation, role: "MEMBER", expiresAt: null },
      boardTitle: "Запуск",
      inviter: { displayName: null, email: "alice@example.com" },
      recipient: { ...recipient, locale: "ru" },
    });
    const message = createMany.mock.calls[0]![0].data[0].message as {
      text: string;
    };
    expect(message.text).toContain("Запуск");
    expect(message.text).toContain("alice@example.com");
    expect(message.text).toContain("«Участник»");
    expect(message.text).not.toContain("Доступ наблюдателя");
  });

  it("formats the viewer expiry in UTC for both locales", () => {
    const date = new Date("2030-01-01T12:30:00.000Z");
    expect(invitationExpiryLabel(date, "en")).toContain("2030");
    expect(invitationExpiryLabel(date, "en")).toContain("UTC");
    expect(invitationExpiryLabel(date, "ru")).toContain("2030");
  });

  it("links to the signed-in invitations tab under PUBLIC_ORIGIN", () => {
    expect(invitationInboxUrl()).toMatch(
      /^https?:\/\/.+\/inbox\?tab=invitations$/,
    );
  });
});

describe("cancelInvitationMail (INBOX-10)", () => {
  it("finishes pending invitation letters for one board/account", async () => {
    const { tx, updateMany } = txMock();
    await cancelInvitationMail(tx, "u-invitee", "b-1");
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        kind: "invitation",
        userId: "u-invitee",
        boardIds: { has: "b-1" },
        finishedAt: null,
      },
      data: expect.objectContaining({ finishedAt: expect.any(Date) }),
    });
  });
});
