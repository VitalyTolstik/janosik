import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { AGENT_SESSION_STALE_MS } from "@janosik/shared";
import request from "supertest";
import { AppModule } from "@/app.module";
import { setupApp } from "@/common/app-setup";
import * as clock from "@/common/database-clock";
import { PrismaService } from "@/common/prisma/prisma.service";
import { wipeAll } from "./support/wipe";

jest.mock("@/config/env", () => {
  const actual =
    jest.requireActual<typeof import("@/config/env")>("@/config/env");
  return { ...actual, env: { ...actual.env, AGENT_REQUIRE_SESSION: true } };
});

describe("Required board agent sessions", () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    setupApp(app);
    await app.listen(0);
    prisma = app.get(PrismaService);
    await wipeAll(prisma);
  });

  afterAll(async () => {
    if (prisma) await wipeAll(prisma);
    await app?.close();
  });

  it("gates board writes and keeps previews, heartbeat and end available", async () => {
    const api = request(app.getHttpServer());
    const account = await api
      .post("/api/v1/auth/register")
      .send({
        email: "required-session@example.com",
        password: "required session test password",
        displayName: "Owner",
      })
      .expect(201);
    const human = { Authorization: `Bearer ${account.body.accessToken}` };
    const board = await api
      .post("/api/v1/boards")
      .set(human)
      .send({ title: "Agent sessions" })
      .expect(201);
    const route = `/api/v1/boards/${board.body.id}`;
    const key = () =>
      api
        .post("/api/v1/users/me/tokens")
        .set(human)
        .send({
          name: randomUUID(),
          scopePreset: "admin",
        })
        .expect(201);
    const token = { Authorization: `Bearer ${(await key()).body.token}` };
    const other = { Authorization: `Bearer ${(await key()).body.token}` };
    const command = (action: Record<string, unknown>) => ({
      commandId: randomUUID(),
      action: { boardId: board.body.id, at: Date.now(), ...action },
    });
    const columnId = randomUUID();
    await api
      .post(route + "/commands")
      .set(human)
      .send(
        command({
          type: "ADD_COLUMN",
          newColumnId: columnId,
          title: "Backlog",
        }),
      )
      .expect(200);
    const cardId = randomUUID();
    const add = command({
      type: "ADD_CARD",
      newCardId: cardId,
      columnId,
      title: "Session task",
    });
    await api.get(route).set(token).expect(200);
    await api
      .post(route + "/plans")
      .set(token)
      .send({ commands: [add] })
      .expect(200);
    await api
      .post(route + "/commands")
      .set(token)
      .send(add)
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("agent_session_required"));
    await api
      .post(route + "/commands/batch")
      .set(token)
      .send({ commands: [add] })
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("agent_session_required"));
    await api
      .post("/api/v1/boards")
      .set(token)
      .send({ title: "Refused" })
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("pat_forbidden"));
    await api
      .post("/api/v1/boards/import")
      .set(token)
      .send({})
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("pat_forbidden"));

    const start = () =>
      api
        .post(route + "/agent-sessions")
        .set(token)
        .set("Idempotency-Key", "required-session-run")
        .send({ name: "Test agent" })
        .expect(201);
    const { id } = (await start()).body;
    expect((await start()).body.id).toBe(id);

    const active = { ...token, "X-Agent-Session": id };
    const heartbeat = () =>
      api
        .post(route + `/agent-sessions/${id}/heartbeat`)
        .set(token)
        .send({ status: "active" })
        .expect(200);
    await api
      .post(route + "/commands")
      .set({ ...other, "X-Agent-Session": id })
      .send(add)
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("agent_session_invalid"));
    await prisma.agentSession.update({
      where: { id },
      data: {
        lastHeartbeatAt: new Date(Date.now() - AGENT_SESSION_STALE_MS - 1_000),
      },
    });
    await api
      .post(route + "/commands")
      .set(active)
      .send(add)
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("agent_session_stale"));
    const databaseTime = new Date(Date.now() + 60_000);
    const renewalClock = jest
      .spyOn(clock, "databaseNow")
      .mockResolvedValue(databaseTime);
    try {
      expect((await heartbeat()).body.lastHeartbeatAt).toBe(
        databaseTime.getTime(),
      );
    } finally {
      renewalClock.mockRestore();
    }
    await api
      .post(route + "/commands")
      .set(active)
      .send(add)
      .expect(200);
    await api
      .post(`/api/v1/cards/${cardId}/comments`)
      .set(token)
      .send({ text: "Refused" })
      .expect(403);
    await api
      .post(`/api/v1/cards/${cardId}/comments`)
      .set(active)
      .send({ text: "Attributed" })
      .expect(201)
      .expect(({ body }) => expect(body.agentSessionId).toBe(id));

    await api
      .post(route + `/agent-sessions/${id}/pause`)
      .set(human)
      .send({})
      .expect(200);
    const later = command({ type: "UPDATE_CARD", cardId, title: "Refused" });
    await api
      .post(route + "/commands")
      .set(active)
      .send(later)
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("agent_paused"));
    await api
      .post(route + "/plans")
      .set(active)
      .send({ commands: [later] })
      .expect(200);
    await heartbeat();
    await api
      .post(route + `/agent-sessions/${id}/end`)
      .set(token)
      .send({ status: "completed" })
      .expect(200);
    await api
      .post(route + "/commands")
      .set(active)
      .send(later)
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("agent_session_closed"));

    const nextColumn = randomUUID();
    await api
      .post(route + "/commands")
      .set(human)
      .send(
        command({
          type: "ADD_COLUMN",
          newColumnId: nextColumn,
          title: "Review",
        }),
      )
      .expect(200);
    const doneColumn = randomUUID();
    await api
      .post(route + "/commands")
      .set(human)
      .send(
        command({
          type: "ADD_COLUMN",
          newColumnId: doneColumn,
          title: "Done",
        }),
      )
      .expect(200);
    await api
      .post(route + "/commands")
      .set(human)
      .send(
        command({
          type: "SET_BOARD_WORKFLOW",
          workflow: {
            schemaVersion: 1,
            enabled: true,
            initialColumnId: columnId,
            doneColumnIds: [doneColumn],
            transitions: [
              {
                id: randomUUID(),
                fromColumnId: columnId,
                toColumnId: nextColumn,
                roles: ["ADMIN", "MEMBER"],
                conditions: ["requireChecklistsDone"],
              },
            ],
          },
        }),
      )
      .expect(200);
    const mcp = path.resolve(process.cwd(), "../mcp");
    const { port } = app.getHttpServer().address() as AddressInfo;
    await promisify(execFile)(
      process.execPath,
      ["test/live-required-session.mjs"],
      {
        cwd: mcp,
        env: {
          ...process.env,
          LIVE_URL: `http://127.0.0.1:${port}`,
          LIVE_PAT: (await key()).body.token,
          LIVE_BOARD: board.body.id,
          LIVE_COLUMN: columnId,
          LIVE_NEXT: nextColumn,
        },
        timeout: 30_000,
      },
    );
  }, 45_000);
});
