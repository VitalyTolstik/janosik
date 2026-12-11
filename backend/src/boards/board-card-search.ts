import { Prisma } from "@prisma/client";
import {
  CARD_PRIORITIES,
  cardIssueKeyNumber,
  DEFAULT_CARD_PRIORITY,
  type BoardCardLookupHit,
  type BoardCardLookupQuery,
} from "@janosik/shared";
import { CARD_ATTACHMENT_WHERE } from "@/attachments/card-attachments";
import type { PrismaService } from "@/common/prisma/prisma.service";

const SNIPPET_LENGTH = 280;

const CARD_FACE_SELECT = {
  id: true,
  issueKey: true,
  title: true,
  column: { select: { title: true, board: { select: { title: true } } } },
  archivedAt: true,
  priority: true,
  assigneeId: true,
  dueDate: true,
  descriptionLength: true,
} satisfies Prisma.CardSelect;

/** The agents' bounded search reuses board membership from the controller. */
export async function searchBoardCardFaces(
  prisma: PrismaService,
  boardId: string,
  options: BoardCardLookupQuery,
): Promise<BoardCardLookupHit[]> {
  const {
    query,
    cardId,
    issueKey,
    labelId,
    assigneeId,
    priority,
    includeArchived,
    includeDescription,
    limit,
  } = options;
  return prisma.$transaction(
    async (tx) => {
      const active: Prisma.CardWhereInput = {
        archivedAt: null,
        column: { boardId, deletedAt: null },
      };
      // Archived cards may live in the soft-deleted orphan column after
      // their original column is deleted.
      const archive: Prisma.CardWhereInput = {
        archivedAt: { not: null },
        column: { boardId },
      };
      const where: Prisma.CardWhereInput = {
        deletedAt: null,
        ...(labelId !== undefined
          ? { labels: { some: { labelId, label: { deletedAt: null } } } }
          : {}),
        ...(assigneeId !== undefined ? { assigneeId } : {}),
        ...(priority !== undefined && priority !== DEFAULT_CARD_PRIORITY
          ? { priority }
          : {}),
      };
      if (priority === DEFAULT_CARD_PRIORITY) {
        where.OR = [{ priority: DEFAULT_CARD_PRIORITY }, { priority: null }];
      }
      const key =
        issueKey ??
        (query && cardIssueKeyNumber(query) !== null ? query : undefined);
      const exact =
        cardId !== undefined || key !== undefined || query !== undefined
          ? await tx.card.findFirst({
              where: {
                ...where,
                ...(includeArchived
                  ? { AND: [{ OR: [active, archive] }] }
                  : active),
                ...(key !== undefined
                  ? { issueKey: key.toUpperCase() }
                  : { id: cardId ?? query }),
              },
              select: CARD_FACE_SELECT,
            })
          : null;
      const rows = exact ? [exact] : [];
      if (
        cardId === undefined &&
        issueKey === undefined &&
        rows.length < limit
      ) {
        const match =
          query === undefined
            ? undefined
            : ({
                OR: [
                  { title: { contains: query, mode: "insensitive" as const } },
                  {
                    description: {
                      contains: query,
                      mode: "insensitive" as const,
                    },
                  },
                  {
                    checklists: {
                      some: {
                        deletedAt: null,
                        items: {
                          some: {
                            deletedAt: null,
                            text: {
                              contains: query,
                              mode: "insensitive" as const,
                            },
                          },
                        },
                      },
                    },
                  },
                  {
                    comments: {
                      some: {
                        deletedAt: null,
                        text: { contains: query, mode: "insensitive" as const },
                      },
                    },
                  },
                  {
                    attachments: {
                      some: {
                        ...CARD_ATTACHMENT_WHERE,
                        fileName: {
                          contains: query,
                          mode: "insensitive" as const,
                        },
                      },
                    },
                  },
                ],
              } satisfies Prisma.CardWhereInput);
        for (const partition of includeArchived
          ? [active, archive]
          : [active]) {
          rows.push(
            ...(await tx.card.findMany({
              where: {
                ...where,
                ...partition,
                ...(exact ? { id: { not: exact.id } } : {}),
                ...(match ? { AND: [match] } : {}),
              },
              orderBy: [
                { column: { position: "asc" } },
                { position: "asc" },
                { id: "asc" },
              ],
              take: limit - rows.length,
              select: CARD_FACE_SELECT,
            })),
          );
          if (rows.length >= limit) break;
        }
      }
      const snippets =
        includeDescription && rows.length > 0
          ? await tx.$queryRaw<
              Array<{ id: string; snippet: string | null }>
            >(Prisma.sql`
          SELECT id, LEFT(description, ${SNIPPET_LENGTH + 1}::int) AS snippet
          FROM "Card"
          WHERE id IN (${Prisma.join(rows.map((row) => row.id))})
        `)
          : [];
      const descriptions = new Map(
        snippets.map((row) => [row.id, row.snippet]),
      );
      return rows.map((row) => {
        const archived = row.archivedAt !== null;
        const snippet = descriptions.get(row.id);
        const priority =
          CARD_PRIORITIES.find((value) => value === row.priority) ??
          DEFAULT_CARD_PRIORITY;
        return {
          id: row.id,
          ...(row.issueKey ? { issueKey: row.issueKey } : {}),
          title: row.title,
          boardId,
          boardTitle: row.column.board.title,
          column: archived ? "(archived)" : row.column.title,
          priority,
          assigneeId: row.assigneeId,
          dueDate: row.dueDate?.getTime() ?? null,
          archived,
          ...(includeDescription
            ? {
                description:
                  snippet && snippet.length > SNIPPET_LENGTH
                    ? `${snippet.slice(0, SNIPPET_LENGTH)}…`
                    : (snippet ?? null),
                descriptionChars: row.descriptionLength,
              }
            : {}),
        };
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
