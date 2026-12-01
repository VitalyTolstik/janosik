import { describe, expect, it } from "vitest";
import { notificationCategory } from "@janosik/shared";
import type {
  AttentionNotificationCounts,
  AttentionNotificationDto,
  AttentionNotificationPage,
  BoardInvitationDto,
} from "@janosik/shared";
import {
  applyInvitationCreated,
  applyInvitationResolved,
  applyNotificationCreated,
  applyNotificationRead,
  applyNotificationReadAll,
} from "@/utils/inbox-live";

const COUNTS: AttentionNotificationCounts = {
  all: 1,
  mentions: 1,
  approvals: 0,
  system: 0,
};

function row(
  patch: Partial<AttentionNotificationDto> &
    Pick<AttentionNotificationDto, "id" | "type">,
): AttentionNotificationDto {
  return {
    boardId: "b-1",
    category: notificationCategory(patch.type),
    cardId: null,
    cardState: null,
    boardArchived: false,
    title: "Needs attention",
    body: null,
    data: null,
    readAt: null,
    createdAt: 1_700_000_000_000,
    ...patch,
  };
}

function page(items: AttentionNotificationDto[]): AttentionNotificationPage {
  return {
    items,
    nextCursor: null,
    unreadCount: items.filter((item) => item.readAt === null).length,
    counts: { ...COUNTS },
  };
}

describe("personal inbox state transitions (INBOX-09)", () => {
  it("adds a created row once and keeps a locally-read timestamp", () => {
    const created = row({ id: "n1", type: "comment.mention" });
    const first = applyNotificationCreated(
      page([]),
      { ...COUNTS, all: 0, mentions: 0 },
      created,
      "all",
      true,
      50,
    );
    expect(first.page.items).toHaveLength(1);
    expect(first.counts).toEqual({ ...COUNTS, all: 1, mentions: 1 });

    const duplicate = applyNotificationCreated(
      first.page,
      first.counts,
      { ...created, readAt: 1 },
      "all",
      false,
      50,
    );
    expect(duplicate.page.items).toHaveLength(1);
    expect(duplicate.page.items[0]?.readAt).toBe(1);
    expect(duplicate.counts).toEqual(first.counts);

    const unreadOnly = applyNotificationCreated(
      first.page,
      first.counts,
      { ...created, readAt: 1 },
      "all",
      true,
      50,
    );
    expect(unreadOnly.page.items).toHaveLength(0);
  });

  it("decrements the category once but takes `all` from the frame", () => {
    const unread = row({ id: "n1", type: "approval.requested" });
    const state = applyNotificationRead(
      page([unread]),
      { all: 2, mentions: 0, approvals: 2, system: 0 },
      "n1",
      1,
      false,
      "all",
    );
    expect(state.counts).toEqual({
      all: 1,
      mentions: 0,
      approvals: 1,
      system: 0,
    });

    // A duplicate read frame must not decrement the category again.
    const again = applyNotificationRead(
      state.page,
      state.counts,
      "n1",
      1,
      false,
      "all",
    );
    expect(again.counts).toEqual(state.counts);
  });

  it("replaces counts and marks matching rows on read-all", () => {
    const mention = row({ id: "n1", type: "comment.mention" });
    const approval = row({ id: "n2", type: "approval.requested" });
    const result = applyNotificationReadAll(
      page([mention, approval]),
      { all: 2, mentions: 0, approvals: 2, system: 0 },
      "mentions",
      false,
      "all",
    );
    expect(
      result.page.items.find((item) => item.id === "n1")?.readAt,
    ).not.toBeNull();
    expect(
      result.page.items.find((item) => item.id === "n2")?.readAt,
    ).toBeNull();
    expect(result.counts).toEqual({
      all: 2,
      mentions: 0,
      approvals: 2,
      system: 0,
    });
  });

  it("keeps invitations idempotent by id", () => {
    const invitation: BoardInvitationDto = {
      id: "inv-1",
      boardId: "b-1",
      boardTitle: "Board",
      role: "MEMBER",
      expiresAt: null,
      createdAt: 1,
      invitedByName: "Owner",
      invitedByEmail: "owner@example.com",
    };
    const list = applyInvitationCreated(null, invitation);
    expect(list).toBeNull();
    expect(applyInvitationCreated([], invitation)).toEqual([invitation]);
    expect(
      applyInvitationCreated([invitation], { ...invitation, role: "VIEWER" }),
    ).toEqual([{ ...invitation, role: "VIEWER" }]);
    expect(applyInvitationResolved([invitation], invitation.id)).toEqual([]);
  });
});
