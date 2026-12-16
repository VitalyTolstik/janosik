import type { BoardCreation } from "@janosik/sdk";
import type { Prisma } from "@prisma/client";
import { readUsage } from "@/commands/command-policy";
import type { PolicyGate } from "@/common/write-policy";
import { boardStarterCommands } from "./board-starter";
import { boardTemplateCommands } from "./board-templates";
import type { CreateBoardDto } from "./dto/create-board.dto";

export function initialCommands(boardId: string, dto: CreateBoardDto) {
  const template = dto.template;
  if (template == null) return;
  const locale = dto.templateLocale ?? "en";
  return template === "starter"
    ? boardStarterCommands(boardId, locale)
    : boardTemplateCommands(
        boardId,
        template,
        locale,
        Date.now(),
        dto.templateDate,
        dto.templateUtcOffsetMinutes ?? 0,
      );
}

/** Read the persisted IDs and counts after server-side remapping. */
export async function checkNewBoards(
  tx: Prisma.TransactionClient,
  gate: PolicyGate,
  actor: Omit<BoardCreation, "boards">,
  records: readonly { boardId: string; createdObjects: number }[],
) {
  const boards: BoardCreation["boards"][number][] = [];
  for (const { boardId, createdObjects } of records) {
    const usage = await readUsage(tx, boardId);
    boards.push(Object.freeze({ boardId, createdObjects, usage }));
  }
  await gate.createBoards(tx, { ...actor, boards: Object.freeze(boards) });
}
