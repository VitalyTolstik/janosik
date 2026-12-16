import { AdminService } from "./admin.service";

it("keeps the master and the board member distinct in bulk moderation", async () => {
  const apply = jest.fn().mockResolvedValue({ seq: 1 });
  const service: Pick<AdminService, "bulkEntity"> = Object.create(
    AdminService.prototype,
  );
  Object.assign(service, {
    commands: { apply },
    prisma: {
      card: {
        findUnique: jest.fn().mockResolvedValue({
          column: { boardId: "board", deletedAt: null },
        }),
      },
      boardMember: {
        findFirst: jest.fn().mockResolvedValue({
          user: { id: "member", email: "member@example.com" },
        }),
      },
    },
    audit: jest.fn(),
  });

  for (const action of ["archive", "delete"] as const) {
    const result = await service.bulkEntity("cards", ["card"], action, {
      id: "master",
      email: "master@example.com",
      role: "OWNER",
      displayName: null,
      lastLoginAt: null,
      createdAt: 1,
    });
    expect(result).toEqual({ affected: 1 });
    expect(apply).toHaveBeenLastCalledWith(
      "board",
      "member",
      expect.objectContaining({
        action: expect.objectContaining({
          type: action === "archive" ? "ARCHIVE_CARD" : "DELETE_CARD",
        }),
      }),
      expect.objectContaining({ actorType: "admin", adminId: "master" }),
    );
  }
});
