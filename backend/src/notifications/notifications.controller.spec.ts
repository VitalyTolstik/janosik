import { BadRequestException } from "@nestjs/common";
import type { AttentionNotificationPage } from "@janosik/shared";
import type { AuthUser } from "@/auth/auth.types";
import type { AttentionService } from "./attention.service";
import { NotificationsController } from "./notifications.controller";

const USER = { id: "user-1" } as AuthUser;

const EMPTY_PAGE: AttentionNotificationPage = {
  items: [],
  nextCursor: null,
  unreadCount: 0,
  counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
};

function makeController() {
  const list = jest.fn().mockResolvedValue(EMPTY_PAGE);
  const service = { list } as unknown as AttentionService;
  return { controller: new NotificationsController(service), list };
}

describe("NotificationsController category query (INBOX-01)", () => {
  it.each(["all", "mentions", "approvals", "system"] as const)(
    "passes category=%s through to the service",
    async (category) => {
      const { controller, list } = makeController();

      await controller.list(
        USER,
        undefined,
        undefined,
        undefined,
        undefined,
        category,
      );

      expect(list).toHaveBeenCalledWith("user-1", { category });
    },
  );

  it("omits the category filter when the parameter is absent", async () => {
    const { controller, list } = makeController();

    await controller.list(USER);

    expect(list).toHaveBeenCalledWith("user-1", {});
  });

  it("rejects a blank category with 400", async () => {
    const { controller, list } = makeController();

    expect(() =>
      controller.list(USER, undefined, undefined, undefined, undefined, ""),
    ).toThrow(BadRequestException);
    expect(list).not.toHaveBeenCalled();
  });

  it("rejects a repeated category parameter (array) with 400", async () => {
    const { controller, list } = makeController();

    expect(() =>
      controller.list(USER, undefined, undefined, undefined, undefined, [
        "mentions",
        "mentions",
      ]),
    ).toThrow(BadRequestException);
    expect(list).not.toHaveBeenCalled();
  });

  it.each(["approval", "mention", "bogus", "Mentions", "approvals,system"])(
    "rejects category=%s with 400",
    async (category) => {
      const { controller, list } = makeController();

      expect(() =>
        controller.list(
          USER,
          undefined,
          undefined,
          undefined,
          undefined,
          category,
        ),
      ).toThrow(BadRequestException);
      expect(list).not.toHaveBeenCalled();
    },
  );

  it("keeps the existing board/unread/cursor/limit parsing", async () => {
    const { controller, list } = makeController();

    await controller.list(USER, "board-1", "true", "cursor-1", "20");

    expect(list).toHaveBeenCalledWith("user-1", {
      boardId: "board-1",
      unreadOnly: true,
      cursor: "cursor-1",
      limit: 20,
    });
  });
});
