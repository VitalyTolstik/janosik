import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type {
  BoardCardDetailDto,
  BoardReadSummaryDto,
  BoardReadyDto,
} from "@janosik/shared";
import request from "supertest";
import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";

const ADMIN_EMAIL = "blocked-done-admin@example.com";
const PASSWORD = "correct horse battery";

/**
 * JC-016 — a `blocks` row stops blocking when its source reaches Done.
 *
 * The row stays in the command log and in every read; only the derived
 * `blocked` fact (summary, detail, ready/work SQL) changes. Done means the
 * configured `workflow.doneColumnIds`, or the last column when no valid
 * setting exists — never a title or locale.
 */
describe("Blocked by Done sources (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let token: string;
  let boardId: string;
  let configuredBoardId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    await wipe(prisma);

    token = await register(ADMIN_EMAIL, "Admin");

    boardId = await createBoard("Fallback Done board");
    await addColumn(boardId, "col-todo", "Todo");
    await addColumn(boardId, "col-doing", "Doing");
    await addColumn(boardId, "col-done", "Done");
    for (const [id, title] of [
      ["card-a", "Source A"],
      ["card-b", "Target B"],
      ["card-c", "Source C"],
      ["card-d", "Target D"],
    ] as const) {
      await addCard(boardId, "col-todo", id, title);
    }
    await addLink(boardId, "link-ab", "card-a", "card-b");
    await addLink(boardId, "link-cb", "card-c", "card-b");
    await addLink(boardId, "link-ad", "card-a", "card-d");

    configuredBoardId = await createBoard("Configured Done board");
    await addColumn(configuredBoardId, "col-backlog", "Backlog");
    await addColumn(configuredBoardId, "col-review", "Review");
    await addColumn(configuredBoardId, "col-finished", "Finished");
    await command(configuredBoardId, {
      type: "SET_BOARD_WORKFLOW",
      workflow: {
        schemaVersion: 1,
        enabled: false,
        initialColumnId: "col-backlog",
        doneColumnIds: ["col-review"],
        transitions: [],
      },
    });
    await addCard(configuredBoardId, "col-backlog", "card-s", "Source S");
    await addCard(configuredBoardId, "col-backlog", "card-t", "Target T");
    await addLink(configuredBoardId, "link-st", "card-s", "card-t");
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

  async function createBoard(title: string): Promise<string> {
    const res = await server()
      .post("/api/v1/boards")
      .set(auth())
      .send({ title })
      .expect(201);
    return res.body.id as string;
  }

  async function command(
    targetBoardId: string,
    action: Record<string, unknown>,
  ): Promise<void> {
    await server()
      .post(`/api/v1/boards/${targetBoardId}/commands`)
      .set(auth())
      .send({
        commandId: randomUUID(),
        action: { boardId: targetBoardId, at: Date.now(), ...action },
      })
      .expect(200);
  }

  function addColumn(
    targetBoardId: string,
    newColumnId: string,
    title: string,
  ): Promise<void> {
    return command(targetBoardId, { type: "ADD_COLUMN", newColumnId, title });
  }

  function addCard(
    targetBoardId: string,
    columnId: string,
    newCardId: string,
    title: string,
  ): Promise<void> {
    return command(targetBoardId, {
      type: "ADD_CARD",
      newCardId,
      columnId,
      title,
    });
  }

  function addLink(
    targetBoardId: string,
    linkId: string,
    cardId: string,
    targetCardId: string,
  ): Promise<void> {
    return command(targetBoardId, {
      type: "ADD_CARD_LINK",
      cardId,
      linkId,
      targetCardId,
      linkType: "blocks",
    });
  }

  function move(
    targetBoardId: string,
    cardId: string,
    fromColumnId: string,
    toColumnId: string,
  ): Promise<void> {
    return command(targetBoardId, {
      type: "MOVE_CARD",
      cardId,
      fromColumnId,
      fromIndex: 0,
      toColumnId,
      toIndex: 0,
    });
  }

  async function blockedFlags(
    targetBoardId = boardId,
  ): Promise<Record<string, boolean>> {
    const res = await server()
      .get(`/api/v1/boards/${targetBoardId}/summary`)
      .query({ limit: 50 })
      .set(auth())
      .expect(200);
    const body = res.body as BoardReadSummaryDto;
    return Object.fromEntries(
      body.columns.flatMap((column) =>
        column.cards.map((card) => [card.id, card.blocked]),
      ),
    );
  }

  async function readyIds(targetBoardId = boardId): Promise<string[]> {
    const res = await server()
      .get(`/api/v1/boards/${targetBoardId}/ready`)
      .query({ limit: 50 })
      .set(auth())
      .expect(200);
    return (res.body as BoardReadyDto).cards.map((card) => card.id);
  }

  it("reads the initial two-blocker state", async () => {
    const flags = await blockedFlags();
    expect(flags["card-b"]).toBe(true);
    expect(flags["card-d"]).toBe(true);
    const ready = await readyIds();
    expect(ready).not.toContain("card-b");
    expect(ready).not.toContain("card-d");
  });

  it("clears only the moved blocker and exposes the target to ready work", async () => {
    await move(boardId, "card-a", "col-todo", "col-done");

    let flags = await blockedFlags();
    // B still has C as an active blocker; D had only A.
    expect(flags["card-b"]).toBe(true);
    expect(flags["card-d"]).toBe(false);

    let ready = await readyIds();
    expect(ready).toContain("card-d");
    expect(ready).not.toContain("card-b");

    // Detail carries the row and marks it inactive rather than deleting it.
    const detail = await server()
      .get(`/api/v1/boards/${boardId}/cards/card-d`)
      .set(auth())
      .expect(200);
    const body = detail.body as BoardCardDetailDto;
    expect(body.blocked).toBe(false);
    expect(body.incomingLinks).toEqual([
      expect.objectContaining({
        id: "link-ad",
        fromCardId: "card-a",
        fromDone: true,
      }),
    ]);

    const batch = await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({ ids: "card-d", detail: "full" })
      .set(auth())
      .expect(200);
    expect(batch.body.cards[0].incomingLinks).toEqual([
      expect.objectContaining({
        id: "link-ad",
        fromCardId: "card-a",
        fromDone: true,
      }),
    ]);

    // Undo restores the pre-move state and the block becomes active again.
    await move(boardId, "card-a", "col-done", "col-todo");
    flags = await blockedFlags();
    expect(flags["card-d"]).toBe(true);
    ready = await readyIds();
    expect(ready).not.toContain("card-d");
  });

  it("unblocks a target only once every blocker is Done", async () => {
    await move(boardId, "card-a", "col-todo", "col-done");
    await move(boardId, "card-c", "col-todo", "col-done");

    const flags = await blockedFlags();
    expect(flags["card-b"]).toBe(false);
    expect(await readyIds()).toContain("card-b");

    // Moving one blocker back reactivates just that row.
    await move(boardId, "card-a", "col-done", "col-todo");
    const after = await blockedFlags();
    expect(after["card-b"]).toBe(true);
    expect(await readyIds()).not.toContain("card-b");
  });

  it("follows the configured Done list, not the column title", async () => {
    await move(configuredBoardId, "card-s", "col-backlog", "col-review");
    expect((await blockedFlags(configuredBoardId))["card-t"]).toBe(false);

    // `col-finished` is last and titled Finished, but Done is configured to
    // `col-review`: a source there blocks again.
    await move(configuredBoardId, "card-s", "col-review", "col-finished");
    expect((await blockedFlags(configuredBoardId))["card-t"]).toBe(true);

    await move(configuredBoardId, "card-s", "col-finished", "col-backlog");
    const res = await server()
      .get(`/api/v1/boards/${configuredBoardId}/summary`)
      .query({ limit: 50 })
      .set(auth())
      .expect(200);
    const body = res.body as BoardReadSummaryDto;
    expect(body.board.workflow?.doneColumnIds).toEqual(["col-review"]);
  });

  it("reactivates when the fallback last column changes", async () => {
    await move(boardId, "card-a", "col-todo", "col-done");
    // A is in the last column, so its row is inactive.
    expect((await blockedFlags())["card-d"]).toBe(false);

    await command(boardId, {
      type: "MOVE_COLUMN",
      columnId: "col-done",
      fromIndex: 2,
      toIndex: 0,
    });
    // The last column is now col-doing; A's Done row is active again.
    expect((await blockedFlags())["card-d"]).toBe(true);

    await command(boardId, {
      type: "MOVE_COLUMN",
      columnId: "col-done",
      fromIndex: 0,
      toIndex: 2,
    });
    expect((await blockedFlags())["card-d"]).toBe(false);
  });

  it("still ignores archived and deleted sources", async () => {
    await addCard(boardId, "col-todo", "card-archived-source", "Archived");
    await addCard(
      boardId,
      "col-todo",
      "card-archived-target",
      "Archived target",
    );
    await addLink(
      boardId,
      "link-archived",
      "card-archived-source",
      "card-archived-target",
    );

    await command(boardId, {
      type: "ARCHIVE_CARD",
      cardId: "card-archived-source",
    });
    expect((await blockedFlags())["card-archived-target"]).toBe(false);
    expect(await readyIds()).toContain("card-archived-target");

    await command(boardId, {
      type: "UNARCHIVE_CARD",
      cardId: "card-archived-source",
      columnId: "col-todo",
    });
    expect((await blockedFlags())["card-archived-target"]).toBe(true);

    await addCard(boardId, "col-todo", "card-deleted-source", "Deleted");
    await addCard(boardId, "col-todo", "card-deleted-target", "Deleted target");
    await addLink(
      boardId,
      "link-deleted",
      "card-deleted-source",
      "card-deleted-target",
    );
    await command(boardId, {
      type: "DELETE_CARD",
      cardId: "card-deleted-source",
    });
    expect((await blockedFlags())["card-deleted-target"]).toBe(false);
  });

  async function wipe(db: PrismaService): Promise<void> {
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
    await db.boardMember.deleteMany();
    await db.apiToken.deleteMany();
    await db.boardShare.deleteMany();
    await db.board.deleteMany();
    await db.refreshToken.deleteMany();
    await db.user.deleteMany();
  }
});
