import { ConflictException } from "@nestjs/common";
import type { Command } from "@prisma/client";

type CommandIdentity = Pick<
  Command,
  "boardId" | "actorId" | "apiTokenId" | "actorType"
>;

/** Check identity before reading any stored result, including legacy rows. */
export function assertReplayIdentity(
  stored: CommandIdentity,
  current: CommandIdentity,
) {
  if (stored.boardId !== current.boardId) {
    throw new ConflictException({
      message: "commandId already used on another board",
      field: "commandId",
      code: "id_conflict",
      conflict: "id",
    });
  }
  if (
    stored.actorId !== current.actorId ||
    stored.actorType !== current.actorType ||
    stored.apiTokenId !== current.apiTokenId
  ) {
    throw new ConflictException({
      message: "commandId already used",
      field: "commandId",
      code: "idempotency_conflict",
    });
  }
}
