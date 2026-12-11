import { randomUUID } from "node:crypto";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  invert,
  type Board,
  type BoardAction,
  type BoardCardSearchResult,
  type CommandResponse,
  type WorkspaceSearchResult,
} from "@janosik/shared";
import request from "supertest";
import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import {
  assertAllBoardPrefixesReserved,
  reserveBoardPrefixes,
  snapshotBoardIds,
} from "@/cards/board-prefix-reservation";
import { backfillCardIssueKeys } from "@/cards/card-issue-key-backfill";
import { CardIssueKeyRepairService } from "@/cards/card-issue-key-repair.service";
import { MaintenanceService } from "@/ops/maintenance.service";

const OWNER_EMAIL = "issue-key-owner@example.com";
const OUTSIDER_EMAIL = "issue-key-outsider@example.com";
const PASSWORD = "correct horse battery";

/**
 * Card issue keys (JC-001): prefix reservation, allocation through every
 * creation path, idempotency, retry/rollback semantics, backfill, exact search
 * and projection filtering.
 */
describe("Card issue keys (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let token: string;
  let outsiderToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    await wipe(prisma);
    token = await register(OWNER_EMAIL, "Owner");
    outsiderToken = await register(OUTSIDER_EMAIL, "Outsider");
  });

  afterAll(async () => {
    await wipe(prisma);
    await app.close();
  });

  const server = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}` });

  function register(email: string, displayName: string): Promise<string> {
    return server()
      .post("/api/v1/auth/register")
      .send({ email, password: PASSWORD, displayName })
      .expect(201)
      .then((res) => res.body.accessToken as string);
  }

  async function createBoard(title: string): Promise<Board> {
    return server()
      .post("/api/v1/boards")
      .set(auth())
      .send({ title })
      .expect(201)
      .then((res) => res.body as Board);
  }

  function commandRequest(
    boardId: string,
    action: Record<string, unknown>,
    commandId = randomUUID(),
  ) {
    return server()
      .post(`/api/v1/boards/${boardId}/commands`)
      .set(auth())
      .send({
        commandId,
        action: { boardId, at: Date.now(), ...action },
      });
  }

  async function command(
    boardId: string,
    action: Record<string, unknown>,
    commandId = randomUUID(),
  ): Promise<CommandResponse> {
    return commandRequest(boardId, action, commandId)
      .expect(200)
      .then((res) => res.body as CommandResponse);
  }

  async function aggregate(boardId: string): Promise<Board> {
    return server()
      .get(`/api/v1/boards/${boardId}`)
      .set(auth())
      .expect(200)
      .then((res) => res.body as Board);
  }

  async function addColumn(
    boardId: string,
    newColumnId: string,
    title = "Todo",
  ): Promise<void> {
    await command(boardId, { type: "ADD_COLUMN", newColumnId, title });
  }

  it("bounds card search on a thousand-card board and prioritizes the short key", async () => {
    const board = await createBoard("Bounded Agents Search");
    const columnId = "bounded-search-col";
    await addColumn(board.id, columnId);
    await command(board.id, {
      type: "ADD_CARD",
      columnId,
      newCardId: "search-other",
      title: "Another card",
    });
    const target = await command(board.id, {
      type: "ADD_CARD",
      columnId,
      newCardId: "search-target",
      title: "Key match",
    });
    const key = target.issueKeys!["search-target"]!;
    const content = "Large description ".repeat(110).trim();
    await prisma.card.createMany({
      data: Array.from({ length: 1_000 }, (_, position) => ({
        id: `agent-search-${position}`,
        columnId,
        position: position + 2,
        title: `Text match ${position}`,
        description: `${key} ${content}`,
      })),
    });
    await command(board.id, {
      type: "UPDATE_CARD",
      cardId: "search-target",
      description: content,
    });
    await server()
      .post("/api/v1/cards/search-other/comments")
      .set(auth())
      .send({ text: "comment-only-result" })
      .expect(201);

    const url = `/api/v1/boards/${board.id}/search/cards`;
    const found = await server()
      .get(url)
      .set(auth())
      .query({
        q: key.toLowerCase(),
        limit: 1,
        includeDescription: 1,
        priority: "medium",
      })
      .expect(200);
    expect(found.body).toMatchObject({
      results: [
        {
          id: "search-target",
          issueKey: key,
          descriptionChars: content.length,
        },
      ],
    });
    expect(found.body.results).toHaveLength(1);
    expect(found.body.results[0].description).toHaveLength(281);
    expect(Buffer.byteLength(found.text)).toBeLessThan(1_500);
    const comment = await server()
      .get(url)
      .set(auth())
      .query({ q: "comment-only-result", limit: 1 })
      .expect(200);
    expect(comment.body.results).toMatchObject([{ id: "search-other" }]);
    expect(comment.body.results[0]).not.toHaveProperty("description");

    await command(board.id, { type: "ARCHIVE_CARD", cardId: "search-target" });
    const excluded = await server()
      .get(url)
      .set(auth())
      .query({ issueKey: key })
      .expect(200);
    expect(excluded.body.results).toEqual([]);
    const archived = await server()
      .get(url)
      .set(auth())
      .query({ issueKey: key, includeArchived: 1 })
      .expect(200);
    expect(archived.body.results).toMatchObject([
      { id: "search-target", archived: true },
    ]);
    const denied = await server()
      .get(url)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .query({ issueKey: key })
      .expect(403);
    expect(denied.text).not.toContain("Key match");
  });

  it("normalises the board title, issues JB-001 and keeps the prefix on rename", async () => {
    const board = await createBoard("Janosik board");
    expect(board.cardKeyPrefix).toBe("JB");
    await addColumn(board.id, "col-jc");

    const created = await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-jc",
      columnId: "col-jc",
      title: "First",
    });
    expect(created.issueKeys).toEqual({ "card-jc": "JB-001" });

    // The optimistic response is not the only path: every projection carries
    // the key, including the list-facing read model and card detail.
    const full = await aggregate(board.id);
    expect(full.cards["card-jc"]?.issueKey).toBe("JB-001");
    const summary = await server()
      .get(`/api/v1/boards/${board.id}/summary`)
      .set(auth())
      .expect(200);
    expect(summary.body.board.cardKeyPrefix).toBe("JB");
    expect(
      summary.body.columns[0].cards.find(
        (card: { id: string }) => card.id === "card-jc",
      ).issueKey,
    ).toBe("JB-001");
    const detail = await server()
      .get(`/api/v1/boards/${board.id}/cards/card-jc`)
      .set(auth())
      .expect(200);
    expect(detail.body.card.issueKey).toBe("JB-001");

    await command(board.id, { type: "RENAME_BOARD", title: "Renamed board" });
    const renamed = await aggregate(board.id);
    expect(renamed.title).toBe("Renamed board");
    expect(renamed.cardKeyPrefix).toBe("JB");
    expect(renamed.cards["card-jc"]?.issueKey).toBe("JB-001");
  });

  it("resolves same-title prefixes with a numeric suffix, including after a board is deleted", async () => {
    const first = await createBoard("Twin board");
    const second = await createBoard("Twin board");
    expect(first.cardKeyPrefix).toBe("TB");
    expect(second.cardKeyPrefix).toBe("TB2");

    // A prefix stays reserved when the board row is physically removed.
    await prisma.boardMember.deleteMany({ where: { boardId: first.id } });
    await prisma.board.delete({ where: { id: first.id } });
    const third = await createBoard("Twin board");
    expect(third.cardKeyPrefix).toBe("TB3");
  });

  it("reserves distinct prefixes for concurrent same-title board creation", async () => {
    const [first, second] = await Promise.all([
      createBoard("Race board"),
      createBoard("Race board"),
    ]);
    expect(new Set([first.cardKeyPrefix, second.cardKeyPrefix])).toEqual(
      new Set(["RB", "RB2"]),
    );
  });

  it("resumes frozen prefix reservation before admitting an import with an earlier createdAt", async () => {
    const title = "Janosik core";
    const earlierId = "old-jc-a";
    const laterId = "old-jc-z";
    const createdAt = new Date("2021-01-01");
    // Reversed insertion order and tied timestamps exercise the id tiebreaker.
    await prisma.board.createMany({
      data: [
        { id: laterId, title, createdAt, deletedAt: new Date() },
        { id: earlierId, title, createdAt, archivedAt: new Date() },
      ],
    });
    await prisma.column.create({
      data: {
        id: "col-jc-legacy",
        title: "Todo",
        boardId: earlierId,
        position: 0,
      },
    });
    await prisma.card.create({
      data: {
        id: "card-jc-legacy",
        title: "Existing card",
        columnId: "col-jc-legacy",
        position: 0,
      },
    });
    const namespace = (boardId: string) =>
      prisma.boardCardKeyNamespace.findUnique({ where: { boardId } });
    const oldCard = () =>
      prisma.card.findUniqueOrThrow({ where: { id: "card-jc-legacy" } });

    const frozenIds = await snapshotBoardIds(prisma);
    expect(frozenIds.slice(0, 2)).toEqual([earlierId, laterId]);
    await expect(assertAllBoardPrefixesReserved(prisma)).rejects.toThrow(
      "has no reserved card-key prefix",
    );
    await expect(
      backfillCardIssueKeys(prisma, { boardId: earlierId }),
    ).rejects.toThrow("Run prefix reservation before backfill");
    expect(await namespace(earlierId)).toBeNull();

    // The progress callback runs after the transaction commits.
    await expect(
      reserveBoardPrefixes(prisma, frozenIds, () => {
        throw new Error("Interrupted after first commit");
      }),
    ).rejects.toThrow("Interrupted after first commit");
    const firstReservation = await namespace(earlierId);
    expect(firstReservation).toMatchObject({
      prefix: "JC",
      lastNumber: 0,
      backfillCompletedAt: null,
    });
    expect(await namespace(laterId)).toBeNull();
    await expect(assertAllBoardPrefixesReserved(prisma)).rejects.toThrow(
      laterId,
    );

    expect(await reserveBoardPrefixes(prisma, frozenIds)).toBe(1);
    expect(await namespace(earlierId)).toEqual(firstReservation);
    expect(await namespace(laterId)).toMatchObject({
      prefix: "JC2",
      lastNumber: 0,
      backfillCompletedAt: null,
    });
    expect(await reserveBoardPrefixes(prisma, frozenIds)).toBe(0);
    await assertAllBoardPrefixesReserved(prisma);
    expect((await oldCard()).issueKey).toBeNull();

    const importedAt = Date.parse("2020-01-01");
    const [imported] = await server()
      .post("/api/v1/boards/import")
      .set(auth())
      .send({
        app: "janosik",
        schemaVersion: 4,
        exportedAt: Date.now(),
        boards: [
          {
            id: "jc-import-source",
            title,
            createdAt: importedAt,
            updatedAt: importedAt,
            columns: [],
            cards: {},
            labels: [],
          },
        ],
      })
      .expect(201)
      .then((res) => res.body as Board[]);
    expect(imported).toMatchObject({
      cardKeyPrefix: "JC3",
      createdAt: importedAt,
    });
    await expect(reserveBoardPrefixes(prisma, frozenIds)).rejects.toThrow(
      "Board set or order changed",
    );
    expect((await oldCard()).issueKey).toBeNull();
    expect(
      (await backfillCardIssueKeys(prisma, { boardId: earlierId })).cards,
    ).toBe(1);
    expect((await oldCard()).issueKey).toBe("JC-001");
  });

  it("keys starter and template cards through the normal command batch", async () => {
    const starter = await server()
      .post("/api/v1/boards")
      .set(auth())
      .send({ title: "Boilerplate board", template: "starter" })
      .expect(201)
      .then((res) => res.body as Board);
    expect(starter.cardKeyPrefix).toBe("BB");
    const starterCards = Object.values(starter.cards);
    expect(starterCards.length).toBeGreaterThan(0);
    expect(
      starterCards.every((card) => /^BB-\d{3,}$/.test(card.issueKey ?? "")),
    ).toBe(true);
    expect(new Set(starterCards.map((card) => card.issueKey)).size).toBe(
      starterCards.length,
    );

    const template = await server()
      .post("/api/v1/boards")
      .set(auth())
      .send({ title: "Sprint demo", template: "sprint" })
      .expect(201)
      .then((res) => res.body as Board);
    expect(template.cardKeyPrefix).toBe("SD");
    expect(
      Object.values(template.cards).every((card) =>
        /^SD-\d{3,}$/.test(card.issueKey ?? ""),
      ),
    ).toBe(true);
  });

  it("retries idempotently without consuming a number", async () => {
    const board = await createBoard("Retry keys");
    await addColumn(board.id, "col-r");
    const commandId = randomUUID();
    const first = await command(
      board.id,
      {
        type: "ADD_CARD",
        newCardId: "card-r1",
        columnId: "col-r",
        title: "First",
      },
      commandId,
    );
    const replay = await command(
      board.id,
      {
        type: "ADD_CARD",
        newCardId: "card-r1",
        columnId: "col-r",
        title: "First",
      },
      commandId,
    );
    expect(first.issueKeys).toEqual({ "card-r1": "RK-001" });
    expect(replay.issueKeys).toEqual(first.issueKeys);
    expect(replay.seq).toBe(first.seq);

    const next = await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-r2",
      columnId: "col-r",
      title: "Second",
    });
    expect(next.issueKeys).toEqual({ "card-r2": "RK-002" });

    // Resumable delivery: the delta/stored result carries the same key, so a
    // reconnecting tab fills it after replaying the action.
    const delta = await server()
      .get(`/api/v1/boards/${board.id}/commands?since=0`)
      .set(auth())
      .expect(200)
      .then(
        (res) =>
          res.body as Array<{
            action: { newCardId?: string };
            issueKeys?: Record<string, string>;
          }>,
      );
    expect(
      delta.find((entry) => entry.action.newCardId === "card-r1")?.issueKeys,
    ).toEqual({ "card-r1": "RK-001" });
  });

  it("allocates concurrent creates uniquely and moves from 999 to 1000", async () => {
    const board = await createBoard("Concurrent keys");
    await addColumn(board.id, "col-c");
    const [left, right] = await Promise.all([
      command(board.id, {
        type: "ADD_CARD",
        newCardId: "card-c1",
        columnId: "col-c",
        title: "One",
      }),
      command(board.id, {
        type: "ADD_CARD",
        newCardId: "card-c2",
        columnId: "col-c",
        title: "Two",
      }),
    ]);
    expect(
      new Set([left.issueKeys?.["card-c1"], right.issueKeys?.["card-c2"]]),
    ).toEqual(new Set(["CK-001", "CK-002"]));

    await prisma.boardCardKeyNamespace.update({
      where: { boardId: board.id },
      data: { lastNumber: 999 },
    });
    const thousand = await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-c3",
      columnId: "col-c",
      title: "Thousand",
    });
    expect(thousand.issueKeys).toEqual({ "card-c3": "CK-1000" });
  });

  it("gives copies new keys and keeps the key through archive, rename and restore", async () => {
    const board = await createBoard("Duplicate keys");
    await addColumn(board.id, "col-dk");
    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-a",
      columnId: "col-dk",
      title: "Original",
    });
    const copyCard = {
      type: "DUPLICATE_CARD",
      cardId: "card-a",
      newCardId: "card-b",
      title: "Copy",
    };
    const copied = await command(board.id, copyCard);
    expect(copied.issueKeys).toEqual({ "card-b": "DK-002" });

    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-e",
      columnId: "col-dk",
      title: "Second source",
    });
    const copyColumn = {
      type: "DUPLICATE_COLUMN",
      columnId: "col-dk",
      newColumnId: "col-dk2",
      newCardIds: ["card-c", "card-d", "card-f"],
      title: "Copy of Todo",
    };
    const duplicatedColumn = await command(board.id, copyColumn);
    expect(duplicatedColumn.issueKeys).toEqual({
      "card-c": "DK-004",
      "card-d": "DK-005",
      "card-f": "DK-006",
    });

    await command(board.id, { type: "ARCHIVE_CARD", cardId: "card-a" });
    await command(board.id, {
      type: "UNARCHIVE_CARD",
      cardId: "card-a",
      columnId: "col-dk",
      index: 0,
    });
    await command(board.id, {
      type: "UPDATE_CARD",
      cardId: "card-a",
      title: "Renamed card",
    });
    const after = await aggregate(board.id);
    expect(after.cards["card-a"]?.issueKey).toBe("DK-001");
    expect(after.cards["card-b"]?.issueKey).toBe("DK-002");

    await command(board.id, { type: "DELETE_CARD", cardId: "card-b" });
    expect(
      (await command(board.id, { ...copyCard, redo: true })).issueKeys,
    ).toEqual(copied.issueKeys);
    await command(board.id, { type: "DELETE_COLUMN", columnId: "col-dk2" });
    expect(
      (await command(board.id, { ...copyColumn, redo: true })).issueKeys,
    ).toEqual(duplicatedColumn.issueKeys);
    await command(board.id, { type: "DELETE_COLUMN", columnId: "col-dk2" });
    await ageAndPurgeCard("card-c");
    await commandRequest(board.id, { ...copyColumn, redo: true })
      .expect(404)
      .expect(({ body }) => expect(body.code).toBe("restore_target_missing"));
    expect(
      await prisma.column.findUnique({ where: { id: "col-dk2" } }),
    ).toMatchObject({ deletedAt: expect.any(Date) });
    await command(board.id, { type: "DELETE_CARD", cardId: "card-b" });
    await ageAndPurgeCard("card-b");
    await commandRequest(board.id, { ...copyCard, redo: true })
      .expect(404)
      .expect(({ body }) => expect(body.code).toBe("restore_target_missing"));
  });

  it("keeps the old key when a soft-deleted card is restored", async () => {
    const board = await createBoard("Restore cards");
    await addColumn(board.id, "col-rs");
    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-rs",
      columnId: "col-rs",
      title: "Restore me",
    });
    const before = await aggregate(board.id);
    // The payload is client-controlled; the server must ignore this key.
    const snapshot = { ...before.cards["card-rs"]!, issueKey: "HACK-999" };

    await command(board.id, { type: "DELETE_CARD", cardId: "card-rs" });
    await command(board.id, {
      type: "RESTORE_CARD",
      card: snapshot,
      columnId: "col-rs",
      index: 0,
    });
    // A client cannot smuggle a key through the restore payload.
    const restored = await aggregate(board.id);
    expect(restored.cards["card-rs"]?.issueKey).toBe("RC-001");
    const row = await prisma.card.findUniqueOrThrow({
      where: { id: "card-rs" },
      select: { issueKey: true },
    });
    expect(row.issueKey).toBe("RC-001");
  });

  it("keeps the key through the ADD_CARD inverse and its redo", async () => {
    const board = await createBoard("Undo keys");
    await addColumn(board.id, "col-u");
    const before = await aggregate(board.id);
    const action = {
      type: "ADD_CARD",
      newCardId: "card-u",
      columnId: "col-u",
      title: "Undo me",
      boardId: board.id,
      at: Date.now(),
    } satisfies BoardAction;
    const originalCommandId = randomUUID();
    const created = await command(board.id, action, originalCommandId);
    expect(created.issueKeys).toEqual({ "card-u": "UK-001" });

    const inverse = invert(before, action);
    if (inverse === null) throw new Error("ADD_CARD has no inverse");
    await command(board.id, inverse as unknown as Record<string, unknown>);
    const rowAfterUndo = await prisma.card.findUniqueOrThrow({
      where: { id: "card-u" },
      select: { issueKey: true, deletedAt: true },
    });
    expect(rowAfterUndo.issueKey).toBe("UK-001");
    expect(rowAfterUndo.deletedAt).not.toBeNull();

    const redoAction = { ...action, redo: true };
    const redo = await command(board.id, redoAction);
    expect(redo.issueKeys).toEqual({ "card-u": "UK-001" });
    const restored = await aggregate(board.id);
    expect(restored.cards["card-u"]?.issueKey).toBe("UK-001");

    await command(board.id, inverse as unknown as Record<string, unknown>);
    await ageAndPurgeCard("card-u");
    const oldReplay = await command(board.id, action, originalCommandId);
    expect(oldReplay).toEqual(created);
    await commandRequest(board.id, redoAction)
      .expect(404)
      .expect(({ body }) => expect(body.code).toBe("restore_target_missing"));
    expect(
      await prisma.card.findUnique({ where: { id: "card-u" } }),
    ).toBeNull();
    const fresh = await command(board.id, {
      ...action,
      newCardId: "card-next-after-purge",
      issueKey: "UK-001",
    });
    expect(fresh.issueKeys).toEqual({ "card-next-after-purge": "UK-002" });
  });

  async function ageAndPurgeCard(cardId: string): Promise<void> {
    await prisma.card.update({
      where: { id: cardId },
      data: { deletedAt: new Date(Date.now() - 2 * 86_400_000) },
    });
    await app.get(MaintenanceService).purgeSoftDeleted(1);
    expect(await prisma.card.findUnique({ where: { id: cardId } })).toBeNull();
  }

  const restoreActions = [
    "RESTORE_CARD",
    "RESTORE_COLUMN",
    "RESTORE_COLUMN_CARDS",
  ] as const;

  async function restoreFixture(
    type: (typeof restoreActions)[number],
    legacy = false,
  ) {
    const { id: boardId } = await createBoard(`Retention ${type}`);
    const columnId = randomUUID();
    const cardId = randomUUID();
    await addColumn(boardId, columnId);
    if (legacy) {
      await prisma.card.create({
        data: { id: cardId, columnId, title: "Legacy card", position: 0 },
      });
    } else {
      await command(boardId, {
        type: "ADD_CARD",
        newCardId: cardId,
        columnId,
        title: "Keep my key",
      });
    }
    const before = await aggregate(boardId);
    const card = before.cards[cardId]!;
    const column = before.columns.find((entry) => entry.id === columnId)!;
    const deleteAction =
      type === "RESTORE_CARD"
        ? { type: "DELETE_CARD", cardId }
        : {
            type:
              type === "RESTORE_COLUMN"
                ? "DELETE_COLUMN"
                : "ARCHIVE_COLUMN_CARDS",
            columnId,
          };
    const stale = { ...card, issueKey: "STALE-999" };
    const restoreAction =
      type === "RESTORE_CARD"
        ? { type, card: stale, columnId, index: 0 }
        : type === "RESTORE_COLUMN"
          ? { type, cards: [stale], column, index: 0 }
          : { type, cards: [stale], columnId, cardIds: [cardId] };
    return { boardId, columnId, cardId, card, deleteAction, restoreAction };
  }

  it.each(restoreActions)(
    "%s keeps the saved key and refuses a purged target",
    async (type) => {
      const { boardId, columnId, cardId, card, deleteAction, restoreAction } =
        await restoreFixture(type);
      await command(boardId, deleteAction);
      const commandId = randomUUID();
      const restored = await command(boardId, restoreAction, commandId);
      expect(restored.issueKeys).toEqual({ [cardId]: card.issueKey });
      expect(await command(boardId, restoreAction, commandId)).toEqual(
        restored,
      );
      expect((await aggregate(boardId)).cards[cardId]?.issueKey).toBe(
        card.issueKey,
      );

      await command(
        boardId,
        type === "RESTORE_COLUMN_CARDS"
          ? { type: "DELETE_CARD", cardId }
          : deleteAction,
      );
      await ageAndPurgeCard(cardId);
      await commandRequest(boardId, restoreAction)
        .expect(404)
        .expect(({ body }) => expect(body.code).toBe("restore_target_missing"));
      const batchCommandId = randomUUID();
      await server()
        .post(`/api/v1/boards/${boardId}/commands/batch`)
        .set(auth())
        .send({
          commands: [
            {
              commandId: batchCommandId,
              action: {
                type: "RENAME_BOARD",
                title: "Rolled back",
                at: Date.now(),
              },
            },
            {
              commandId: randomUUID(),
              action: { ...restoreAction, at: Date.now() },
            },
          ],
        })
        .expect(404)
        .expect(({ body }) => expect(body.code).toBe("restore_target_missing"));
      expect(
        await prisma.command.count({ where: { id: batchCommandId } }),
      ).toBe(0);
      expect((await aggregate(boardId)).title).not.toBe("Rolled back");
      expect(
        await prisma.card.findUnique({ where: { id: cardId } }),
      ).toBeNull();
      expect(
        await prisma.boardCardKeyNamespace.findUnique({ where: { boardId } }),
      ).toMatchObject({ lastNumber: 1 });
      if (type === "RESTORE_COLUMN") {
        // The first refusal happened with the deleted column row still present.
        expect(
          await prisma.column.findUnique({ where: { id: columnId } }),
        ).toMatchObject({
          deletedAt: expect.any(Date),
        });
        await prisma.column.update({
          where: { id: columnId },
          data: { deletedAt: new Date(Date.now() - 2 * 86_400_000) },
        });
        await app.get(MaintenanceService).purgeSoftDeleted(1);
        await commandRequest(boardId, {
          ...restoreAction,
          column: { ...restoreAction.column, cardIds: [] },
          cards: [],
        })
          .expect(404)
          .expect(({ body }) =>
            expect(body).toMatchObject({
              code: "restore_target_missing",
              message: expect.stringContaining("column"),
            }),
          );
      }
    },
  );

  it.each(restoreActions)(
    "%s issues precisely one key to a legacy card",
    async (type) => {
      const { boardId, cardId, card, deleteAction, restoreAction } =
        await restoreFixture(type, true);
      expect(card.issueKey).toBeUndefined();
      await command(boardId, deleteAction);
      const restored = await command(boardId, restoreAction);
      const namespace = await prisma.boardCardKeyNamespace.findUniqueOrThrow({
        where: { boardId },
      });
      expect(namespace.lastNumber).toBe(1);
      expect(restored.issueKeys).toEqual({
        [cardId]: `${namespace.prefix}-001`,
      });
      expect((await aggregate(boardId)).cards[cardId]?.issueKey).toBe(
        `${namespace.prefix}-001`,
      );
    },
  );

  it("assigns fresh keys on import and ignores the exported key", async () => {
    const source = await createBoard("Imported keys");
    await addColumn(source.id, "col-i");
    await command(source.id, {
      type: "ADD_CARD",
      newCardId: "card-i",
      columnId: "col-i",
      title: "Imported card",
    });
    const envelope = {
      app: "janosik",
      schemaVersion: 4,
      exportedAt: Date.now(),
      boards: [
        {
          id: "imported-board",
          title: "Imported board",
          columns: [
            {
              id: "imported-column",
              title: "Todo",
              cardIds: ["imported-card"],
              createdAt: Date.now(),
            },
          ],
          cards: {
            "imported-card": {
              id: "imported-card",
              issueKey: "OLD-999",
              title: "Imported card",
              labelIds: [],
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          },
          labels: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
    };
    const imported = await server()
      .post("/api/v1/boards/import")
      .set(auth())
      .send(envelope)
      .expect(201)
      .then((res) => res.body as Board[]);
    expect(imported).toHaveLength(1);
    expect(imported[0]!.cardKeyPrefix).toBe("IB");
    const card = Object.values(imported[0]!.cards)[0]!;
    expect(card.issueKey).toMatch(/^IB-\d{3,}$/);
    expect(card.issueKey).not.toBe("OLD-999");
  });

  it("finds a card by exact key, case-insensitively, on the board and globally", async () => {
    const board = await createBoard("Search keys");
    await addColumn(board.id, "col-sk");
    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-sk",
      columnId: "col-sk",
      title: "Searchable",
    });
    const boardHit = await server()
      .get(`/api/v1/boards/${board.id}/search?q=sk-001`)
      .set(auth())
      .expect(200)
      .then((res) => res.body as BoardCardSearchResult);
    expect(boardHit.cardIds).toContain("card-sk");
    expect(boardHit.matches).toContainEqual({
      cardId: "card-sk",
      matchIn: "issueKey",
      cardTitle: "Searchable",
      issueKey: "SK-001",
    });

    const global = await server()
      .get("/api/v1/boards/search?q=SK-001")
      .set(auth())
      .expect(200)
      .then((res) => res.body as WorkspaceSearchResult);
    expect(global.matches).toContainEqual(
      expect.objectContaining({
        boardId: board.id,
        cardId: "card-sk",
        cardTitle: "Searchable",
        matchIn: "issueKey",
        issueKey: "SK-001",
      }),
    );

    // An outsider neither reads the board nor sees it in the workspace scan.
    const outsiderToken = await server()
      .post("/api/v1/auth/login")
      .send({ email: OUTSIDER_EMAIL, password: PASSWORD })
      .expect(200)
      .then((res) => res.body.accessToken as string);
    await server()
      .get(`/api/v1/boards/${board.id}/search?q=SK-001`)
      .set({ Authorization: `Bearer ${outsiderToken}` })
      .expect(403);
    const outsiderSearch = await server()
      .get("/api/v1/boards/search?q=SK-001")
      .set({ Authorization: `Bearer ${outsiderToken}` })
      .expect(200)
      .then((res) => res.body as WorkspaceSearchResult);
    expect(outsiderSearch.matches).toHaveLength(0);
  });

  it("scopes exact-key search to a board-scoped API token", async () => {
    const scoped = await createBoard("Search keys");
    await addColumn(scoped.id, "col-scope");
    await command(scoped.id, {
      type: "ADD_CARD",
      newCardId: "card-scope",
      columnId: "col-scope",
      title: "Scoped",
    });
    const other = await createBoard("Other keys");
    await addColumn(other.id, "col-other");
    await command(other.id, {
      type: "ADD_CARD",
      newCardId: "card-other",
      columnId: "col-other",
      title: "Other",
    });

    const token = await server()
      .post("/api/v1/users/me/tokens")
      .set(auth())
      .send({
        name: "issue-key-scope",
        boardId: scoped.id,
        scopePreset: "worker",
      })
      .expect(201)
      .then((res) => res.body.token as string);

    const own = await server()
      .get("/api/v1/boards/search?q=SK2-001")
      .set({ Authorization: `Bearer ${token}` })
      .expect(200)
      .then((res) => res.body as WorkspaceSearchResult);
    expect(own.matches).toContainEqual(
      expect.objectContaining({ boardId: scoped.id, matchIn: "issueKey" }),
    );
    const foreign = await server()
      .get("/api/v1/boards/search?q=OK-001")
      .set({ Authorization: `Bearer ${token}` })
      .expect(200)
      .then((res) => res.body as WorkspaceSearchResult);
    expect(foreign.matches).toHaveLength(0);
  });

  it("strips keys and the prefix from live and snapshot public routes", async () => {
    const board = await createBoard("Share keys");
    await addColumn(board.id, "col-sh");
    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-sh",
      columnId: "col-sh",
      title: "Shared card",
    });

    for (const mode of ["live", "snapshot"] as const) {
      const share = await server()
        .post(`/api/v1/boards/${board.id}/shares`)
        .set(auth())
        .send({ mode })
        .expect(201)
        .then((res) => res.body as { token: string });
      const publicBoard = await server()
        .get(`/api/v1/share/${share.token}`)
        .expect(200)
        .then((res) => res.body.board as Board);
      expect(publicBoard.cardKeyPrefix).toBeUndefined();
      expect(publicBoard.cards["card-sh"]?.issueKey).toBeUndefined();
      expect(publicBoard.cards["card-sh"]?.title).toBe("Shared card");
    }
  });

  it("does not return a false 409 when every key exists but the marker is NULL", async () => {
    const board = await createBoard("Marker keys");
    await addColumn(board.id, "col-mk");
    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-mk1",
      columnId: "col-mk",
      title: "Existing",
    });
    await prisma.boardCardKeyNamespace.update({
      where: { boardId: board.id },
      data: { backfillCompletedAt: null },
    });

    const next = await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-mk2",
      columnId: "col-mk",
      title: "Next",
    });
    expect(next.issueKeys).toEqual({ "card-mk2": "MK-002" });
    const namespace = await prisma.boardCardKeyNamespace.findUniqueOrThrow({
      where: { boardId: board.id },
      select: { backfillCompletedAt: true },
    });
    expect(namespace.backfillCompletedAt).not.toBeNull();
  });

  it("catches up a NULL written by an old backend after the marker", async () => {
    const board = await createBoard("Legacy keys");
    await addColumn(board.id, "col-lk");
    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-lk1",
      columnId: "col-lk",
      title: "First",
    });
    // Simulate an old API replica creating a card after the backfill marker:
    // its writer does not know the new column, so the row has issueKey NULL.
    await prisma.card.create({
      data: {
        id: "card-legacy",
        columnId: "col-lk",
        title: "Created by old backend",
        position: 1,
      },
    });

    const created = await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-lk2",
      columnId: "col-lk",
      title: "New backend",
    });
    expect(created.issueKeys).toEqual({
      "card-legacy": "LK-002",
      "card-lk2": "LK-003",
    });
    expect(created.versions).toHaveProperty("card:card-legacy");
    const rows = await prisma.card.findMany({
      where: { id: { in: ["card-legacy", "card-lk2"] } },
      select: { id: true, issueKey: true },
    });
    expect(
      Object.fromEntries(rows.map((row) => [row.id, row.issueKey])),
    ).toEqual({
      "card-legacy": "LK-002",
      "card-lk2": "LK-003",
    });

    const delta = await server()
      .get(`/api/v1/boards/${board.id}/commands?since=0`)
      .set(auth())
      .expect(200)
      .then(
        (res) =>
          res.body as Array<{
            action: { newCardId?: string };
            issueKeys?: Record<string, string>;
          }>,
      );
    expect(
      delta.find((entry) => entry.action.newCardId === "card-lk2")?.issueKeys,
    ).toEqual({
      "card-legacy": "LK-002",
      "card-lk2": "LK-003",
    });
  });

  it("repairs the last legacy NULL without waiting for a new allocation", async () => {
    const board = await createBoard("Gap keys");
    await addColumn(board.id, "col-rp");
    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-rp1",
      columnId: "col-rp",
      title: "First",
    });
    await prisma.card.create({
      data: {
        id: "card-rp-last",
        columnId: "col-rp",
        title: "Last card from old backend",
        position: 1,
      },
    });
    expect(
      await prisma.card.findUniqueOrThrow({
        where: { id: "card-rp-last" },
        select: { issueKey: true },
      }),
    ).toMatchObject({ issueKey: null });

    await app.get(CardIssueKeyRepairService).repair();

    expect(
      await prisma.card.findUniqueOrThrow({
        where: { id: "card-rp-last" },
        select: { issueKey: true },
      }),
    ).toEqual({ issueKey: "GK-002" });
    // No command/new card was needed for the repair.
    expect(
      await prisma.card.count({
        where: { column: { boardId: board.id } },
      }),
    ).toBe(2);
  });

  it("backfills deterministically, idempotently and without consuming on dry-run", async () => {
    const board = await createBoard("Backfill keys");
    await addColumn(board.id, "col-b");
    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-b1",
      columnId: "col-b",
      title: "One",
    });
    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-b2",
      columnId: "col-b",
      title: "Two",
    });
    // Simulate a pre-migration board.
    await prisma.card.updateMany({
      where: { column: { boardId: board.id } },
      data: { issueKey: null },
    });
    await prisma.boardCardKeyNamespace.deleteMany({
      where: { boardId: board.id },
    });

    const dry = await backfillCardIssueKeys(prisma, {
      boardId: board.id,
      dryRun: true,
    });
    expect(dry.cards).toBe(2);
    expect(
      await prisma.card.count({
        where: { column: { boardId: board.id }, issueKey: { not: null } },
      }),
    ).toBe(0);
    expect(
      await prisma.boardCardKeyNamespace.count({
        where: { boardId: board.id },
      }),
    ).toBe(0);

    await reserveBoardPrefixes(prisma, await snapshotBoardIds(prisma));
    const run = await backfillCardIssueKeys(prisma, { boardId: board.id });
    expect(run.cards).toBe(2);
    const rows = await prisma.card.findMany({
      where: { column: { boardId: board.id } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, issueKey: true },
    });
    expect(rows.map((row) => row.issueKey)).toEqual(["BK-001", "BK-002"]);

    const again = await backfillCardIssueKeys(prisma, { boardId: board.id });
    expect(again.cards).toBe(0);
  });

  it("refuses live allocation while a partial backfill still owns the old range", async () => {
    const board = await createBoard("Pending keys");
    await addColumn(board.id, "col-p");
    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-p1",
      columnId: "col-p",
      title: "Old one",
    });
    await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-p2",
      columnId: "col-p",
      title: "Old two",
    });
    await prisma.card.updateMany({
      where: { column: { boardId: board.id } },
      data: { issueKey: null },
    });
    await prisma.boardCardKeyNamespace.deleteMany({
      where: { boardId: board.id },
    });
    await reserveBoardPrefixes(prisma, await snapshotBoardIds(prisma));

    // One batch, one card: the namespace still has a missing key and the
    // live allocator must not issue PK-002 ahead of it.
    const partial = await backfillCardIssueKeys(prisma, {
      boardId: board.id,
      batchSize: 1,
      limit: 1,
    });
    expect(partial.cards).toBe(1);

    const refused = await commandRequest(board.id, {
      type: "ADD_CARD",
      newCardId: "card-p3",
      columnId: "col-p",
      title: "Too early",
    }).expect(409);
    expect(refused.body).toMatchObject({ code: "card_keys_backfilling" });

    const rest = await backfillCardIssueKeys(prisma, { boardId: board.id });
    expect(rest.cards).toBe(1);
    const created = await command(board.id, {
      type: "ADD_CARD",
      newCardId: "card-p3",
      columnId: "col-p",
      title: "After backfill",
    });
    expect(created.issueKeys).toEqual({ "card-p3": "PK-003" });
  });

  it("backfills archived and soft-deleted cards", async () => {
    const board = await createBoard("Trash keys");
    await addColumn(board.id, "col-t");
    for (const id of ["card-t1", "card-t2", "card-t3"]) {
      await command(board.id, {
        type: "ADD_CARD",
        newCardId: id,
        columnId: "col-t",
        title: id,
      });
    }
    await command(board.id, { type: "ARCHIVE_CARD", cardId: "card-t2" });
    await command(board.id, { type: "DELETE_CARD", cardId: "card-t3" });
    await prisma.card.updateMany({
      where: { column: { boardId: board.id } },
      data: { issueKey: null },
    });
    await prisma.boardCardKeyNamespace.deleteMany({
      where: { boardId: board.id },
    });

    await reserveBoardPrefixes(prisma, await snapshotBoardIds(prisma));
    const run = await backfillCardIssueKeys(prisma, { boardId: board.id });
    expect(run.cards).toBe(3);
    const rows = await prisma.card.findMany({
      where: { column: { boardId: board.id } },
      select: { issueKey: true, archivedAt: true, deletedAt: true },
    });
    expect(rows.every((row) => /^TK-\d{3,}$/.test(row.issueKey ?? ""))).toBe(
      true,
    );
    expect(rows.some((row) => row.archivedAt !== null)).toBe(true);
    expect(rows.some((row) => row.deletedAt !== null)).toBe(true);
  });

  it("marks the reserved namespace of an empty old board complete without numbers", async () => {
    const board = await createBoard("Empty keys");
    await prisma.boardCardKeyNamespace.deleteMany({
      where: { boardId: board.id },
    });
    await reserveBoardPrefixes(prisma, await snapshotBoardIds(prisma));
    const run = await backfillCardIssueKeys(prisma, { boardId: board.id });
    expect(run.cards).toBe(0);
    const namespace = await prisma.boardCardKeyNamespace.findUniqueOrThrow({
      where: { boardId: board.id },
      select: { prefix: true, lastNumber: true, backfillCompletedAt: true },
    });
    expect(namespace.prefix).toBe("EK");
    expect(namespace.lastNumber).toBe(0);
    expect(namespace.backfillCompletedAt).not.toBeNull();
  });

  async function wipe(db: PrismaService): Promise<void> {
    await db.commandKey.deleteMany();
    await db.attachment.deleteMany();
    await db.cardLink.deleteMany();
    await db.cardLabel.deleteMany();
    await db.checklistItem.deleteMany();
    await db.checklist.deleteMany();
    await db.commentRevision.deleteMany();
    await db.comment.deleteMany();
    await db.activity.deleteMany();
    await db.command.deleteMany();
    await db.card.deleteMany();
    await db.column.deleteMany();
    await db.label.deleteMany();
    await db.boardCardKeyNamespace.deleteMany();
    await db.boardMember.deleteMany();
    await db.boardShare.deleteMany();
    await db.board.deleteMany();
    await db.apiToken.deleteMany();
    await db.refreshToken.deleteMany();
    await db.user.deleteMany();
  }
});
