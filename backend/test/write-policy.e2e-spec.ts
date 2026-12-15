import { randomUUID } from "node:crypto";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type {
  Decision,
  SqlPort,
  ValidatedIntent,
  WritePolicy,
} from "@janosik/sdk";
import { AppModule } from "@/app.module";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { wipeAll } from "./support/wipe";

class Probe implements WritePolicy {
  readonly requires = { protocol: 1, addCard: 1 } as const;
  readonly intents: ValidatedIntent[] = [];

  async check(port: SqlPort, intent: ValidatedIntent): Promise<Decision> {
    const rows = await port.query<{
      id: string;
    }>`SELECT ${intent.boardId}::text AS id`;
    expect(rows).toEqual([{ id: intent.boardId }]);
    this.intents.push(intent);
    return { kind: "allow" };
  }
}

class Extension {}

it("counts archived cards even when their original column no longer exists", async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [
      AppModule.register({
        mode: "extended",
        extension: { module: Extension, providers: [Probe], exports: [Probe] },
        policy: Probe,
      }),
    ],
  }).compile();
  const app = moduleRef.createNestApplication();
  setupApp(app);
  try {
    await app.init();
    await wipeAll(app.get(PrismaService));
    const api = request(app.getHttpServer());
    const user = await api
      .post("/api/v1/auth/register")
      .send({
        email: "policy@example.com",
        password: "correct horse battery",
        displayName: "Owner",
      })
      .expect(201);
    const auth = { Authorization: `Bearer ${user.body.accessToken}` };
    const board = await api
      .post("/api/v1/boards")
      .set(auth)
      .send({ title: "Policy" })
      .expect(201);
    const boardId: string = board.body.id;
    const endpoint = `/api/v1/boards/${boardId}/commands`;
    const send = (action: Record<string, unknown>) =>
      api
        .post(endpoint)
        .set(auth)
        .send({
          commandId: randomUUID(),
          action: { boardId, at: Date.now(), ...action },
        })
        .expect(200);

    const archive = randomUUID();
    const target = randomUUID();
    const cardId = randomUUID();
    await send({ type: "ADD_COLUMN", newColumnId: archive, title: "Old" });
    await send({ type: "ADD_COLUMN", newColumnId: target, title: "New" });
    await send({
      type: "ADD_CARD",
      newCardId: cardId,
      columnId: archive,
      title: "Archived",
    });
    await send({ type: "ARCHIVE_CARD", cardId });
    await send({ type: "DELETE_COLUMN", columnId: archive });
    await send({
      type: "ADD_CARD",
      newCardId: randomUUID(),
      columnId: target,
      title: "Next",
    });

    expect(app.get(Probe).intents).toEqual([
      expect.objectContaining({ boardId, cardsBefore: 0, cardsAfter: 1 }),
      expect.objectContaining({ boardId, cardsBefore: 1, cardsAfter: 2 }),
    ]);
  } finally {
    await app.close();
  }
});
