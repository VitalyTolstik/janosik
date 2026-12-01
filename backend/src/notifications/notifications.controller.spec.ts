import { BadRequestException } from "@nestjs/common";
import type {
  AttentionNotificationDto,
  AttentionNotificationPage,
  AttentionNotificationReadAllResponse,
} from "@janosik/shared";
import type { AuthUser } from "@/auth/auth.types";
import type { AttentionService } from "./attention.service";
import { NotificationsController } from "./notifications.controller";

const USER = { id: "user-1" } as AuthUser;

const EMPTY_COUNTS = { all: 0, mentions: 0, approvals: 0, system: 0 };

const EMPTY_PAGE: AttentionNotificationPage = {
  items: [],
  nextCursor: null,
  unreadCount: 0,
  counts: EMPTY_COUNTS,
};

const EMPTY_DTO: AttentionNotificationDto = {
  id: "notification-1",
  type: "comment.mention",
  category: "mention",
  boardId: "board-1",
  cardId: null,
  cardState: null,
  boardArchived: false,
  title: "Mention",
  body: null,
  data: null,
  readAt: null,
  createdAt: 0,
};

const EMPTY_READ_ALL: AttentionNotificationReadAllResponse = {
  updated: 0,
  counts: EMPTY_COUNTS,
};

function makeController() {
  const list = jest.fn().mockResolvedValue(EMPTY_PAGE);
  const markRead = jest.fn().mockResolvedValue(EMPTY_DTO);
  const markUnread = jest.fn().mockResolvedValue(EMPTY_DTO);
  const markAllRead = jest.fn().mockResolvedValue(EMPTY_READ_ALL);
  const service = {
    list,
    markRead,
    markUnread,
    markAllRead,
  } as unknown as AttentionService;
  return {
    controller: new NotificationsController(service),
    list,
    markRead,
    markUnread,
    markAllRead,
  };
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

describe("NotificationsController read model v2 (INBOX-02)", () => {
  it("delegates the unread undo route", async () => {
    const { controller, markUnread } = makeController();

    await expect(controller.unread(USER, "notification-1")).resolves.toBe(
      EMPTY_DTO,
    );
    expect(markUnread).toHaveBeenCalledWith("user-1", "notification-1");
  });

  it("defaults read-all to the global all-category scope", async () => {
    const { controller, markAllRead } = makeController();

    await controller.readAll(USER, {});

    expect(markAllRead).toHaveBeenCalledWith("user-1", undefined, "all");
  });

  it("passes boardId and category through read-all", async () => {
    const { controller, markAllRead } = makeController();

    await controller.readAll(USER, {
      boardId: "board-1",
      category: "mentions",
    });

    expect(markAllRead).toHaveBeenCalledWith("user-1", "board-1", "mentions");
  });

  it.each(["approval", "mention", "bogus", "Mentions", "approvals,system"])(
    "rejects read-all category=%s with 400",
    (category) => {
      const { controller, markAllRead } = makeController();

      expect(() =>
        controller.readAll(USER, {
          boardId: "board-1",
          category: category as never,
        }),
      ).toThrow(BadRequestException);
      expect(markAllRead).not.toHaveBeenCalled();
    },
  );

  it.each(["", ["mentions", "mentions"], null, 3])(
    "rejects malformed read-all category %p with 400",
    (category) => {
      const { controller, markAllRead } = makeController();

      expect(() =>
        controller.readAll(USER, {
          category: category as never,
        }),
      ).toThrow(BadRequestException);
      expect(markAllRead).not.toHaveBeenCalled();
    },
  );
});
