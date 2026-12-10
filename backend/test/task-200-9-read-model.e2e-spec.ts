import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type {
  BoardCardDetailDto,
  BoardCardDetailsDto,
  BoardCardPageDto,
  BoardEpicDetailDto,
  BoardReadSummaryDto,
  CommandResponse,
  WorkspaceSearchResult,
} from "@janosik/shared";
import request from "supertest";
import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";

const ADMIN_EMAIL = "read-model-admin@example.com";
const VIEWER_EMAIL = "read-model-viewer@example.com";
const OUTSIDER_EMAIL = "read-model-outsider@example.com";
const PASSWORD = "correct horse battery";

/**
 * TASK-200.9 — read model v1: summary, cursor pages, card detail and the
 * legacy full-read capability gate.
 */
describe("Board read model v1 (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let adminToken: string;
  let viewerToken: string;
  let outsiderToken: string;
  let boardId: string;
  let archivedBoardId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    await wipe(prisma);

    adminToken = await register(ADMIN_EMAIL, "Admin");
    viewerToken = await register(VIEWER_EMAIL, "Viewer");
    outsiderToken = await register(OUTSIDER_EMAIL, "Outsider");

    boardId = await createBoard("Read model board");
    await command(boardId, {
      type: "ADD_COLUMN",
      newColumnId: "col-1",
      title: "Todo",
    });
    await command(boardId, {
      type: "ADD_COLUMN",
      newColumnId: "col-2",
      title: "Doing",
    });
    await command(boardId, {
      type: "ADD_LABEL",
      label: { id: "label-1", name: "urgent", color: "red" },
    });
    for (const [id, title] of [
      ["card-1", "First"],
      ["card-2", "Second"],
      ["card-3", "Third"],
      ["card-4", "Fourth"],
      ["card-doing", "Doing card"],
      ["card-archived", "Archived card"],
    ] as const) {
      await command(boardId, {
        type: "ADD_CARD",
        newCardId: id,
        columnId: id === "card-doing" ? "col-2" : "col-1",
        title,
      });
    }
    await command(boardId, {
      type: "UPDATE_CARD",
      cardId: "card-2",
      description: "a searchable body",
    });
    await command(boardId, {
      type: "SET_CARD_LABEL",
      cardId: "card-2",
      labelId: "label-1",
      on: true,
    });
    await command(boardId, {
      type: "ADD_CHECKLIST",
      cardId: "card-2",
      newChecklistId: "check-1",
      title: "Steps",
    });
    await command(boardId, {
      type: "ADD_CHECKLIST_ITEM",
      cardId: "card-2",
      checklistId: "check-1",
      newItemId: "item-1",
      text: "do it",
    });
    await command(boardId, {
      type: "SET_CHECKLIST_ITEM_DONE",
      cardId: "card-2",
      checklistId: "check-1",
      itemId: "item-1",
      done: true,
    });
    await command(boardId, {
      type: "ADD_CARD_LINK",
      cardId: "card-1",
      linkId: "link-1",
      targetCardId: "card-2",
      linkType: "blocks",
    });
    await command(boardId, {
      type: "ARCHIVE_CARD",
      cardId: "card-archived",
    });
    await command(boardId, {
      type: "ADD_EPIC",
      epic: {
        id: "epic-1",
        title: "Checkout reliability",
        description: "Epic-only retry notes.",
        color: "rose",
        status: "active",
        position: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    for (const cardId of ["card-2", "card-doing"] as const) {
      await command(boardId, {
        type: "SET_CARD_EPIC",
        cardId,
        epicId: "epic-1",
      });
    }
    await invite(viewerToken, boardId, VIEWER_EMAIL, "VIEWER");

    archivedBoardId = await createBoard("Archived read model");
    await command(archivedBoardId, {
      type: "ADD_COLUMN",
      newColumnId: "archived-col",
      title: "Todo",
    });
    await command(archivedBoardId, {
      type: "ADD_CARD",
      newCardId: "archived-card",
      columnId: "archived-col",
      title: "Still here",
    });
    await command(archivedBoardId, { type: "ARCHIVE_BOARD" });
  });

  afterAll(async () => {
    await wipe(prisma);
    await app.close();
  });

  const server = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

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
      .set(auth(adminToken))
      .send({ title })
      .expect(201);
    return res.body.id as string;
  }

  async function command(
    targetBoardId: string,
    action: Record<string, unknown>,
    commandId = randomUUID(),
  ): Promise<CommandResponse> {
    const res = await server()
      .post(`/api/v1/boards/${targetBoardId}/commands`)
      .set(auth(adminToken))
      .send({
        commandId,
        action: { boardId: targetBoardId, at: Date.now(), ...action },
      })
      .expect(200);
    return res.body as CommandResponse;
  }

  async function invite(
    token: string,
    targetBoardId: string,
    email: string,
    role: "VIEWER" | "MEMBER",
  ): Promise<void> {
    await server()
      .post(`/api/v1/boards/${targetBoardId}/members`)
      .set(auth(adminToken))
      .send({ email, role })
      .expect(201);
    const invitations = await server()
      .get("/api/v1/invitations")
      .set(auth(token))
      .expect(200);
    const invitation = invitations.body.find(
      (row: { boardId: string }) => row.boardId === targetBoardId,
    );
    await server()
      .post(`/api/v1/invitations/${invitation.id}/accept`)
      .set(auth(token))
      .expect(200);
  }

  it("returns a summary with full id order, counts and no detail bodies", async () => {
    const res = await server()
      .get(`/api/v1/boards/${boardId}/summary`)
      .query({ limit: 2 })
      .set(auth(adminToken))
      .expect(200)
      .expect("X-Board-Seq", /^\d+$/);
    expect(res.headers["x-janosik-read-model"]).toBe("v1");
    expect(res.headers["vary"]).toContain("Accept-Encoding");
    expect(res.headers["etag"]).toMatch(/^W\/"/);

    const body = res.body as BoardReadSummaryDto;
    expect(body.readModel).toBe("v1");
    expect(body.firstPageLimit).toBe(2);
    expect(body.board).toMatchObject({
      id: boardId,
      title: "Read model board",
      role: "ADMIN",
    });
    const todo = body.columns.find((column) => column.id === "col-1")!;
    expect(todo.count).toBe(4);
    expect(todo.archivedCount).toBe(1);
    expect(todo.cardIds).toEqual(["card-1", "card-2", "card-3", "card-4"]);
    expect(todo.cards.map((card) => card.id)).toEqual(["card-1", "card-2"]);
    expect(todo.hasMore).toBe(true);
    expect(todo.nextCursor).toEqual(expect.any(String));
    expect(body.archivedCardIds).toEqual(["card-archived"]);
    expect(body.archivedCards.map((card) => card.id)).toEqual([
      "card-archived",
    ]);
    expect(body.labels).toEqual([
      { id: "label-1", name: "urgent", color: "red" },
    ]);
    expect(body.seq).toEqual(expect.any(Number));

    const card = todo.cards.find((entry) => entry.id === "card-2")!;
    expect(card).toMatchObject({
      title: "Second",
      descriptionChars: "a searchable body".length,
      checklistItemCount: 1,
      checklistDoneCount: 1,
      linkCount: 1,
      blocked: true,
      labelIds: ["label-1"],
    });
    // The whole payload never carries a description, checklist or link row.
    expect(JSON.stringify(body)).not.toContain("a searchable body");
    expect(JSON.stringify(body)).not.toContain("Epic-only retry notes.");
    expect(card).not.toHaveProperty("description");
    expect(card).not.toHaveProperty("checklists");
    expect(card).not.toHaveProperty("links");
    expect(body.epics).toEqual([
      expect.objectContaining({
        id: "epic-1",
        title: "Checkout reliability",
        progress: { total: 2, done: 1, open: 1 },
      }),
    ]);
    expect(body.epics?.[0]).not.toHaveProperty("description");

    // Conditional validation: same representation, same validator, 304 with
    // no body but the SSE baseline.
    await server()
      .get(`/api/v1/boards/${boardId}/summary`)
      .query({ limit: 2 })
      .set(auth(adminToken))
      .set("If-None-Match", res.headers.etag as string)
      .expect(304)
      .expect("X-Board-Seq", /^\d+$/);
  });

  it("pages a column with a keyset cursor and rejects foreign cursors", async () => {
    const first = await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({ columnId: "col-1", limit: 2 })
      .set(auth(adminToken))
      .expect(200);
    const firstBody = first.body as BoardCardPageDto;
    expect(firstBody.cards.map((card) => card.id)).toEqual([
      "card-1",
      "card-2",
    ]);
    expect(firstBody.total).toBe(4);
    expect(firstBody.hasMore).toBe(true);
    expect(firstBody.nextCursor).toEqual(expect.any(String));
    expect(JSON.stringify(firstBody)).not.toContain("a searchable body");

    const second = await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({
        columnId: "col-1",
        limit: 2,
        cursor: firstBody.nextCursor,
      })
      .set(auth(adminToken))
      .expect(200);
    const secondBody = second.body as BoardCardPageDto;
    expect(secondBody.cards.map((card) => card.id)).toEqual([
      "card-3",
      "card-4",
    ]);
    expect(secondBody.hasMore).toBe(false);
    expect(secondBody.nextCursor).toBeNull();

    // Same cursor on another column is not replayable.
    await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({
        columnId: "col-2",
        limit: 2,
        cursor: firstBody.nextCursor,
      })
      .set(auth(adminToken))
      .expect(400);
    await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({ columnId: "col-1", cursor: "not-a-cursor" })
      .set(auth(adminToken))
      .expect(400);
    // The cursor is validated before a conditional read can answer 304.
    await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({ columnId: "col-1", cursor: "not-a-cursor" })
      .set(auth(adminToken))
      .set("If-None-Match", "*")
      .expect(400);
    // A wildcard validator must not skip the subresource existence check.
    await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({ columnId: "missing-column" })
      .set(auth(adminToken))
      .set("If-None-Match", "*")
      .expect(404);
    // A column from another board is not an id oracle.
    await server()
      .get(`/api/v1/boards/${archivedBoardId}/cards`)
      .query({ columnId: "col-1" })
      .set(auth(adminToken))
      .expect(404);

    const archived = await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({ archived: 1 })
      .set(auth(adminToken))
      .expect(200);
    expect(
      (archived.body as BoardCardPageDto).cards.map((card) => card.id),
    ).toEqual(["card-archived"]);
    expect((archived.body as BoardCardPageDto).archived).toBe(true);
  });

  it("returns one full card detail and hides cards of other boards", async () => {
    const res = await server()
      .get(`/api/v1/boards/${boardId}/cards/card-2`)
      .set(auth(adminToken))
      .expect(200);
    const body = res.body as BoardCardDetailDto;
    expect(body.card).toMatchObject({
      id: "card-2",
      title: "Second",
      description: "a searchable body",
      labelIds: ["label-1"],
      checklists: [
        {
          id: "check-1",
          title: "Steps",
          items: [{ id: "item-1", text: "do it", done: true }],
        },
      ],
    });
    expect(body.card).not.toHaveProperty("links");
    expect(body.columnId).toBe("col-1");
    expect(body.blocked).toBe(true);
    expect(body.linkCount).toBe(1);
    expect(body.incomingLinks).toEqual([
      {
        id: "link-1",
        type: "blocks",
        fromCardId: "card-1",
        fromArchived: false,
      },
    ]);

    const viewer = await server()
      .get(`/api/v1/boards/${boardId}/cards/card-2`)
      .set(auth(viewerToken))
      .expect(200);
    expect((viewer.body as BoardCardDetailDto).card.description).toBe(
      "a searchable body",
    );

    await server()
      .get(`/api/v1/boards/${archivedBoardId}/cards/card-2`)
      .set(auth(adminToken))
      .expect(404);
    await server()
      .get(`/api/v1/boards/${boardId}/cards/missing-card`)
      .set(auth(adminToken))
      .set("If-None-Match", "*")
      .expect(404);
    await server()
      .get(`/api/v1/boards/${boardId}/cards/card-2`)
      .set(auth(adminToken))
      .set("If-None-Match", "*")
      .expect(304);
    await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({ ids: "card-1,missing-card", detail: "full" })
      .set(auth(adminToken))
      .set("If-None-Match", "*")
      .expect(404);
    await server()
      .get(`/api/v1/boards/${boardId}/cards/card-2`)
      .set(auth(outsiderToken))
      .expect(403);

    const source = await server()
      .get(`/api/v1/boards/${boardId}/cards/card-1`)
      .set(auth(adminToken))
      .expect(200);
    expect((source.body as BoardCardDetailDto).card.links).toEqual([
      { id: expect.any(String), type: "blocks", targetCardId: "card-2" },
    ]);
    expect((source.body as BoardCardDetailDto).incomingLinks).toEqual([]);

    // Batch preimages are bounded and full-detail only.
    const batch = await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({ ids: "card-1,card-2", detail: "full" })
      .set(auth(adminToken))
      .expect(200);
    expect((batch.body as BoardCardDetailsDto).cards).toHaveLength(2);
    // All-or-nothing, like the single-card read (no silent partial batch).
    await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({ ids: "card-1,missing-card", detail: "full" })
      .set(auth(adminToken))
      .expect(404);
    await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({ ids: "card-1,card-2" })
      .set(auth(adminToken))
      .expect(400);
    await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({
        ids: Array.from({ length: 51 }, (_, index) => `x-${index}`).join(","),
        detail: "full",
      })
      .set(auth(adminToken))
      .expect(400);
  });

  it("resolves case-insensitive short keys only on the requested board", async () => {
    const archived = await prisma.card.findUniqueOrThrow({
      where: { id: "card-archived" },
      select: { issueKey: true },
    });
    const issueKey = archived.issueKey;
    if (issueKey === null) throw new Error("Expected an issued card key");
    const path = (id: string, key: string) =>
      `/api/v1/boards/${id}/cards/by-key/${encodeURIComponent(key)}`;

    await server()
      .get(path(boardId, issueKey.toLowerCase()))
      .set(auth(viewerToken))
      .expect(200, { cardId: "card-archived" });
    await server()
      .get(path(archivedBoardId, issueKey))
      .set(auth(adminToken))
      .expect(404);
    await server()
      .get(path(boardId, issueKey))
      .set(auth(outsiderToken))
      .expect(403);
    await server().get(path(boardId, issueKey)).expect(401);
    await server()
      .get(path(boardId, "UNKNOWN-999"))
      .set(auth(viewerToken))
      .expect(404);
  });

  it("returns one epic with its description and live progress", async () => {
    const res = await server()
      .get(`/api/v1/boards/${boardId}/epics/epic-1`)
      .set(auth(adminToken))
      .expect(200)
      .expect("X-Board-Seq", /^\d+$/);
    expect(res.headers["x-janosik-read-model"]).toBe("v1");
    expect(res.headers["etag"]).toMatch(/^W\/"/);
    const body = res.body as BoardEpicDetailDto;
    expect(body.boardId).toBe(boardId);
    expect(body.epic).toMatchObject({
      id: "epic-1",
      title: "Checkout reliability",
      description: "Epic-only retry notes.",
      color: "rose",
      status: "active",
    });
    // card-2 (todo) is open, card-doing is in the workflow's done column.
    expect(body.progress).toEqual({ total: 2, done: 1, open: 1 });
    expect(body.aggregateRevision).toEqual(expect.any(Number));

    await server()
      .get(`/api/v1/boards/${boardId}/epics/epic-1`)
      .set(auth(viewerToken))
      .expect(200);
    await server()
      .get(`/api/v1/boards/${boardId}/epics/epic-1`)
      .set(auth(outsiderToken))
      .expect(403);
    // A foreign or missing epic id is not an oracle either.
    await server()
      .get(`/api/v1/boards/${archivedBoardId}/epics/epic-1`)
      .set(auth(adminToken))
      .set("If-None-Match", "*")
      .expect(404);
    await server()
      .get(`/api/v1/boards/${boardId}/epics/missing-epic`)
      .set(auth(adminToken))
      .set("If-None-Match", "*")
      .expect(404);
    await server()
      .get(`/api/v1/boards/${boardId}/epics/epic-1`)
      .set(auth(adminToken))
      .set("If-None-Match", "*")
      .expect(304);
  });

  it("assigns permanent board-local epic numbers across concurrent writes and restores", async () => {
    const target = await createBoard("Numbers board");
    const another = await createBoard("Another numbers board");
    const added = (id: string) => ({
      type: "ADD_EPIC",
      epic: {
        id,
        title: id,
        status: "active",
        color: "rose",
        position: 0,
        createdAt: 1,
        updatedAt: 1,
        issueNumber: 80,
      },
    });
    const firstId = randomUUID();
    const secondId = randomUUID();
    const requestId = randomUUID();
    const firstAction = { ...added(firstId), at: Date.now() };
    const [first, second] = await Promise.all([
      command(target, firstAction, requestId),
      command(target, added(secondId)),
    ]);
    const issued = first.epicIssueNumbers?.[firstId];
    expect([issued, second.epicIssueNumbers?.[secondId]].sort()).toEqual([
      1, 2,
    ]);
    expect(await command(target, firstAction, requestId)).toEqual(first);

    await command(target, {
      type: "UPDATE_EPIC",
      epicId: firstId,
      title: "Renamed",
    });
    await command(target, {
      type: "SET_EPIC_STATUS",
      epicId: firstId,
      status: "completed",
    });
    await command(target, {
      type: "SET_EPIC_STATUS",
      epicId: firstId,
      status: "active",
    });
    await command(target, { type: "DELETE_EPIC", epicId: firstId });
    const nextId = randomUUID();
    expect((await command(target, added(nextId))).epicIssueNumbers).toEqual({
      [nextId]: 3,
    });

    const restored = await command(target, {
      ...firstAction,
      type: "RESTORE_EPIC",
      inverse: true,
      index: 0,
    });
    expect(restored.epicIssueNumbers).toEqual({ [firstId]: issued });

    const ownId = randomUUID();
    expect((await command(another, added(ownId))).epicIssueNumbers).toEqual({
      [ownId]: 1,
    });

    const details = await server()
      .get(`/api/v1/boards/${target}/epics/${firstId}`)
      .set(auth(adminToken))
      .expect(200);
    expect((details.body as BoardEpicDetailDto).epic.issueNumber).toBe(issued);

    const summary = await server()
      .get(`/api/v1/boards/${target}/summary`)
      .set(auth(adminToken))
      .expect(200);
    expect((summary.body as BoardReadSummaryDto).epics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: firstId, issueNumber: issued }),
      ]),
    );
  });

  it("finds the same epic key on accessible boards and hides it from other users", async () => {
    const target = await createBoard("Epic key search");
    const id = randomUUID();
    await command(target, {
      type: "ADD_EPIC",
      epic: {
        id,
        title: "Independent epic",
        status: "active",
        color: "rose",
        position: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    });
    const search = (token: string, q: string) =>
      server()
        .get("/api/v1/boards/search")
        .query({ q })
        .set(auth(token))
        .expect(200);

    const owner = (await search(adminToken, "ep-1"))
      .body as WorkspaceSearchResult;
    expect(owner.epicKeyMatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "epic-1", boardId, issueNumber: 1 }),
        expect.objectContaining({ id, boardId: target, issueNumber: 1 }),
      ]),
    );
    const viewer = (await search(viewerToken, "EP-1"))
      .body as WorkspaceSearchResult;
    expect(viewer.epicKeyMatches?.map((row) => row.boardId)).toEqual([boardId]);
    expect(
      (await search(outsiderToken, "EP-1")).body.epicKeyMatches,
    ).toBeUndefined();
    expect(
      (await search(adminToken, "EP-01")).body.epicKeyMatches,
    ).toBeUndefined();
  });

  it("keeps the legacy full read for old clients and gates it explicitly", async () => {
    const legacy = await server()
      .get(`/api/v1/boards/${boardId}`)
      .set(auth(adminToken))
      .expect(200)
      .expect("X-Janosik-Read-Model", "full");
    expect(legacy.body.cards["card-2"].description).toBe("a searchable body");

    await server()
      .get(`/api/v1/boards/${boardId}`)
      .set(auth(adminToken))
      .set("X-Janosik-Read-Model", "v1")
      .expect(400)
      .expect((res) => {
        expect(res.body.code).toBe("read_model_required");
      });
    await server()
      .get(`/api/v1/boards/${boardId}`)
      .query({ projection: "full" })
      .set(auth(adminToken))
      .set("X-Janosik-Read-Model", "v1")
      .expect(200);
    await server()
      .get(`/api/v1/boards/${boardId}`)
      .set(auth(adminToken))
      .set("X-Janosik-Read-Model", "v2")
      .expect(400)
      .expect((res) => {
        expect(res.body.code).toBe("invalid_read_model");
      });
  });

  it("captures the label-delete preimage inside the command transaction", async () => {
    const labelBoard = await createBoard("Label preimage board");
    await command(labelBoard, {
      type: "ADD_COLUMN",
      newColumnId: "label-col",
      title: "Todo",
    });
    await command(labelBoard, {
      type: "ADD_LABEL",
      label: { id: "deep-label", name: "deep", color: "blue" },
    });
    for (const id of ["deep-a", "deep-b", "deep-c"] as const) {
      await command(labelBoard, {
        type: "ADD_CARD",
        newCardId: id,
        columnId: "label-col",
        title: id,
      });
    }
    for (const cardId of ["deep-a", "deep-b"]) {
      await command(labelBoard, {
        type: "SET_CARD_LABEL",
        cardId,
        labelId: "deep-label",
        on: true,
      });
    }

    // The deprecated read route stays for an older UI during a rolling
    // deploy; the current contract uses the command response below.
    const legacyPreimage = await server()
      .get(`/api/v1/boards/${labelBoard}/labels/deep-label/assignments`)
      .set(auth(adminToken))
      .expect(200)
      .expect("Cache-Control", "no-store");
    expect(
      (legacyPreimage.body as Array<{ cardId: string }>)
        .map((row) => row.cardId)
        .sort(),
    ).toEqual(["deep-a", "deep-b"]);

    // `deep-c` is labelled by an earlier command of the *same* transaction.
    // A preimage read outside the board write lock cannot see that row; the
    // snapshot must, because that is exactly the state DELETE_LABEL removes.
    const batch = await server()
      .post(`/api/v1/boards/${labelBoard}/commands/batch`)
      .set(auth(adminToken))
      .send({
        commands: [
          {
            commandId: randomUUID(),
            action: {
              type: "SET_CARD_LABEL",
              cardId: "deep-c",
              labelId: "deep-label",
              on: true,
              boardId: labelBoard,
              at: Date.now(),
            },
          },
          {
            commandId: randomUUID(),
            action: {
              type: "DELETE_LABEL",
              labelId: "deep-label",
              boardId: labelBoard,
              at: Date.now(),
            },
          },
        ],
      })
      .expect(200);
    const responses = batch.body.results as CommandResponse[];
    expect(
      responses[1].preimage?.labelAssignments
        .map((assignment) => assignment.cardId)
        .sort(),
    ).toEqual(["deep-a", "deep-b", "deep-c"]);
    const assignments = await prisma.cardLabel.findMany({
      where: { labelId: "deep-label" },
    });
    expect(assignments).toEqual([]);
  });

  it("serializes a concurrent label add against the delete snapshot", async () => {
    const raceBoard = await createBoard("Label race board");
    await command(raceBoard, {
      type: "ADD_COLUMN",
      newColumnId: "race-col",
      title: "Todo",
    });
    await command(raceBoard, {
      type: "ADD_LABEL",
      label: { id: "race-label", name: "race", color: "green" },
    });
    for (const id of ["race-a", "race-b", "race-c"] as const) {
      await command(raceBoard, {
        type: "ADD_CARD",
        newCardId: id,
        columnId: "race-col",
        title: id,
      });
    }
    for (const cardId of ["race-a", "race-b"]) {
      await command(raceBoard, {
        type: "SET_CARD_LABEL",
        cardId,
        labelId: "race-label",
        on: true,
      });
    }

    // Both requests are in flight together; the board advisory lock decides
    // the order. Either the add commits before the delete (and is in the
    // snapshot), or it waits and the delete finds it already gone. No row may
    // survive and the two original assignments must always be restorable.
    const [deleted] = await Promise.all([
      command(raceBoard, { type: "DELETE_LABEL", labelId: "race-label" }),
      command(raceBoard, {
        type: "SET_CARD_LABEL",
        cardId: "race-c",
        labelId: "race-label",
        on: true,
      }),
    ]);
    const snapshot = (
      deleted.preimage?.labelAssignments.map((row) => row.cardId) ?? []
    ).sort();
    expect(snapshot).toEqual(expect.arrayContaining(["race-a", "race-b"]));
    expect(snapshot.length === 2 || snapshot.length === 3).toBe(true);
    expect(
      await prisma.cardLabel.findMany({ where: { labelId: "race-label" } }),
    ).toEqual([]);
  });

  it("serves archived boards read-only and enforces membership", async () => {
    const summary = await server()
      .get(`/api/v1/boards/${archivedBoardId}/summary`)
      .set(auth(adminToken))
      .expect(200);
    const body = summary.body as BoardReadSummaryDto;
    expect(body.board.archivedAt).toEqual(expect.any(Number));
    expect(body.columns[0]?.cards.map((card) => card.id)).toEqual([
      "archived-card",
    ]);

    const page = await server()
      .get(`/api/v1/boards/${archivedBoardId}/cards`)
      .query({ columnId: "archived-col" })
      .set(auth(adminToken))
      .expect(200);
    expect((page.body as BoardCardPageDto).cards[0]?.title).toBe("Still here");

    await server()
      .get(`/api/v1/boards/${boardId}/summary`)
      .set(auth(outsiderToken))
      .expect(403);
    await server()
      .get(`/api/v1/boards/${boardId}/cards`)
      .query({ columnId: "col-1" })
      .set(auth(outsiderToken))
      .expect(403);
    await server()
      .get(`/api/v1/boards/${boardId}/summary`)
      .set(auth(viewerToken))
      .expect(200);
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
