import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type { AddressInfo } from "node:net";
import type { ReadableStreamReadResult } from "node:stream/web";
import type {
  AttentionNotificationDto,
  BoardInvitationDto,
  UserSseEvent,
} from "@janosik/shared";
import request from "supertest";
import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { RealtimeService } from "@/realtime/realtime.service";
import { sseTiming } from "@/realtime/sse-timing";
import { refreshCookieValue } from "./support/cookies";
import { wipeAll } from "./support/wipe";

const OWNER_EMAIL = "sse-owner@example.com";
const RECIPIENT_EMAIL = "sse-recipient@example.com";
const OUTSIDER_EMAIL = "sse-outsider@example.com";
const DECLINER_EMAIL = "sse-decliner@example.com";
const PASSWORD = "correct horse battery";

interface Session {
  token: string;
  id: string;
  refresh: string;
}

/**
 * Personal inbox SSE (INBOX-09).
 *
 * One authenticated channel per recipient, browser-session only. The suite
 * pins the stream auth (401/PAT 403), heartbeat, created/read/read-all and
 * invitation frames, multi-tab delivery, cross-user isolation, the
 * rollback/no-event contract and the logout teardown.
 */
describe("Personal inbox SSE (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let realtime: RealtimeService;
  let baseUrl: string;
  let owner: Session;
  let recipient: Session;
  let outsider: Session;
  let decliner: Session;
  let boardId: string;
  let cardId: string;
  let pat: string;
  const previousKeepAlive = sseTiming.keepAliveMs;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.listen(0);
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
    prisma = app.get(PrismaService);
    realtime = app.get(RealtimeService);
    await wipeAll(prisma);
    // A short cadence keeps the heartbeat/logout assertions fast.
    sseTiming.keepAliveMs = 100;

    owner = await register(OWNER_EMAIL, "Owner");
    recipient = await register(RECIPIENT_EMAIL, "Recipient");
    outsider = await register(OUTSIDER_EMAIL, "Outsider");
    decliner = await register(DECLINER_EMAIL, "Decliner");

    boardId = await server()
      .post("/api/v1/boards")
      .set(auth(owner.token))
      .send({ title: "Personal stream board" })
      .expect(201)
      .then((res) => res.body.id as string);

    await server()
      .post(`/api/v1/boards/${boardId}/members`)
      .set(auth(owner.token))
      .send({ email: RECIPIENT_EMAIL, role: "MEMBER" })
      .expect(201);
    await acceptInvitation(recipient);

    await command({
      type: "ADD_COLUMN",
      newColumnId: "col-sse",
      title: "Todo",
    });
    cardId = await command({
      type: "ADD_CARD",
      newCardId: "card-sse",
      columnId: "col-sse",
      title: "Stream card",
    }).then(() => "card-sse");

    pat = await server()
      .post("/api/v1/users/me/tokens")
      .set(auth(recipient.token))
      .send({ name: "sse-test", expiresAt: null, scopePreset: "worker" })
      .expect(201)
      .then((res) => res.body.token as string);
  });

  afterAll(async () => {
    sseTiming.keepAliveMs = previousKeepAlive;
    await wipeAll(prisma);
    await app.close();
  });

  const server = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function register(
    email: string,
    displayName: string,
  ): Promise<Session> {
    const response = await server()
      .post("/api/v1/auth/register")
      .send({ email, password: PASSWORD, displayName })
      .expect(201);
    return {
      token: response.body.accessToken as string,
      id: response.body.user.id as string,
      refresh: refreshCookieValue(response) ?? "",
    };
  }

  async function invitationId(session: Session): Promise<string> {
    const response = await server()
      .get("/api/v1/invitations")
      .set(auth(session.token))
      .expect(200);
    const row = (response.body as BoardInvitationDto[]).find(
      (entry) => entry.boardId === boardId,
    );
    if (row === undefined) throw new Error("Invitation not found");
    return row.id;
  }

  async function acceptInvitation(session: Session): Promise<void> {
    await server()
      .post(`/api/v1/invitations/${await invitationId(session)}/accept`)
      .set(auth(session.token))
      .expect(200);
  }

  async function command(action: Record<string, unknown>): Promise<void> {
    const response = await server()
      .post(`/api/v1/boards/${boardId}/commands`)
      .set(auth(owner.token))
      .send({
        commandId: `sse-${Math.random().toString(36).slice(2)}`,
        action: { ...action, at: Date.now() },
      });
    if (response.status !== 200) {
      throw new Error(
        `Command rejected (${response.status}): ${JSON.stringify(response.body)}`,
      );
    }
  }

  async function mentionRecipient(text: string): Promise<void> {
    const mention = `[@Recipient](https://janosik.invalid/mention/${recipient.id})`;
    await server()
      .post(`/api/v1/cards/${cardId}/comments`)
      .set(auth(owner.token))
      .send({ text: `${text} ${mention}` })
      .expect(201);
  }

  function openReader(token: string) {
    return fetch(`${baseUrl}/users/me/events`, {
      headers: {
        Accept: "text/event-stream",
        ...auth(token),
      },
    });
  }

  function readWithTimeout(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    ms: number,
  ): Promise<ReadableStreamReadResult<Uint8Array>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for SSE data")),
        ms,
      );
      reader.read().then(
        (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  function frameReader(response: Response) {
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("No response body");
    const decoder = new TextDecoder();
    let buffer = "";
    const pending: UserSseEvent[] = [];

    const next = async <T extends UserSseEvent["type"]>(
      type: T,
      timeoutMs = 8_000,
    ): Promise<Extract<UserSseEvent, { type: T }>> => {
      const parked = pending.findIndex((frame) => frame.type === type);
      if (parked !== -1) {
        return pending.splice(parked, 1)[0] as Extract<
          UserSseEvent,
          { type: T }
        >;
      }
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        for (;;) {
          const separator = buffer.indexOf("\n\n");
          if (separator === -1) break;
          const block = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const payload = block
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          if (payload === "") continue;
          const frame = JSON.parse(payload) as UserSseEvent;
          if (frame.type === type) {
            return frame as Extract<UserSseEvent, { type: T }>;
          }
          pending.push(frame);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Timed out waiting for ${type} (buffered ${JSON.stringify(pending)})`,
          );
        }
        const chunk = await readWithTimeout(reader, remaining);
        if (chunk.done) throw new Error(`Stream ended before ${type}`);
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    };

    const none = async (
      type: UserSseEvent["type"],
      timeoutMs = 400,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const parked = pending.findIndex((frame) => frame.type === type);
        if (parked !== -1) {
          throw new Error(
            `Unexpected ${type} frame: ${JSON.stringify(pending[parked])}`,
          );
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await readWithTimeout(reader, remaining);
        } catch {
          return;
        }
        if (chunk.done) return;
        buffer += decoder.decode(chunk.value, { stream: true });
        for (;;) {
          const separator = buffer.indexOf("\n\n");
          if (separator === -1) break;
          const block = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const payload = block
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          if (payload === "") continue;
          const frame = JSON.parse(payload) as UserSseEvent;
          if (frame.type === type) {
            throw new Error(`Unexpected ${type} frame: ${payload}`);
          }
          pending.push(frame);
        }
      }
    };

    const ended = async (timeoutMs = 5_000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        const chunk = await readWithTimeout(reader, remaining);
        if (chunk.done) return true;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    };

    const close = async (): Promise<void> => {
      await reader.cancel().catch(() => undefined);
      await response.body?.cancel().catch(() => undefined);
    };

    return { next, none, ended, close };
  }

  async function waitFor(
    predicate: () => boolean,
    timeoutMs = 5_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for a condition");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("rejects an anonymous caller and a personal API token", async () => {
    await server().get("/api/v1/users/me/events").expect(401);

    const forbidden = await server()
      .get("/api/v1/users/me/events")
      .set(auth(pat))
      .expect(403);
    expect(forbidden.body).toMatchObject({ code: "pat_forbidden" });
  });

  it("streams notification.created, read, unread, read_all and heartbeats", async () => {
    const response = await openReader(recipient.token);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const sse = frameReader(response);
    try {
      await sse.next("keepalive");
      await sse.next("keepalive");

      await mentionRecipient("Hello");
      const created = await sse.next("notification.created");
      expect(created.item).toMatchObject({
        type: "comment.mention",
        category: "mention",
        boardId,
        readAt: null,
      });
      expect(created.item.title.length).toBeGreaterThan(0);
      expect(created.item.data).toMatchObject({
        boardTitle: "Personal stream board",
        cardTitle: "Stream card",
      });

      const read = await server()
        .post(`/api/v1/users/me/notifications/${created.item.id}/read`)
        .set(auth(recipient.token))
        .expect(200);
      expect((read.body as AttentionNotificationDto).readAt).not.toBeNull();

      const readFrame = await sse.next("notification.read");
      expect(readFrame).toEqual({
        type: "notification.read",
        id: created.item.id,
        unreadCount: 0,
      });

      await server()
        .post(`/api/v1/users/me/notifications/${created.item.id}/unread`)
        .set(auth(recipient.token))
        .expect(200);
      expect(await sse.next("notification.unread")).toEqual({
        type: "notification.unread",
        id: created.item.id,
        unreadCount: 1,
      });

      const readAll = await server()
        .post("/api/v1/users/me/notifications/read-all")
        .set(auth(recipient.token))
        .send({ category: "all" })
        .expect(200);
      const readAllFrame = await sse.next("notification.read_all");
      expect(readAllFrame).toEqual({
        type: "notification.read_all",
        category: "all",
        updated: readAll.body.updated,
        counts: readAll.body.counts,
      });
    } finally {
      await sse.close();
    }
  });

  it("delivers one frame to every tab of the recipient and to nobody else", async () => {
    const tabOne = frameReader(await openReader(recipient.token));
    const tabTwo = frameReader(await openReader(recipient.token));
    const other = frameReader(await openReader(outsider.token));
    try {
      await mentionRecipient("Across tabs");
      await tabOne.next("notification.created");
      await tabTwo.next("notification.created");

      await server()
        .post("/api/v1/users/me/notifications/read-all")
        .set(auth(recipient.token))
        .send({ category: "mentions" })
        .expect(200);
      const [first, second] = await Promise.all([
        tabOne.next("notification.read_all"),
        tabTwo.next("notification.read_all"),
      ]);
      expect(first).toEqual(second);
      await other.none("notification.read_all");
      await other.none("notification.created");
    } finally {
      await tabOne.close();
      await tabTwo.close();
      await other.close();
    }
  });

  it("streams invitation.created/resolved after commit and nothing on a rolled-back invite", async () => {
    const response = await openReader(outsider.token);
    const sse = frameReader(response);
    try {
      await server()
        .post(`/api/v1/boards/${boardId}/members`)
        .set(auth(owner.token))
        .send({ email: OUTSIDER_EMAIL, role: "VIEWER" })
        .expect(201);
      const created = await sse.next("invitation.created");
      expect(created.invitation).toMatchObject({
        boardId,
        boardTitle: "Personal stream board",
        role: "VIEWER",
        invitedByName: "Owner",
        invitedByEmail: OWNER_EMAIL,
        expiresAt: null,
      });

      const id = created.invitation.id;
      await server()
        .post(`/api/v1/invitations/${id}/accept`)
        .set(auth(outsider.token))
        .expect(200);
      expect(await sse.next("invitation.resolved")).toEqual({
        type: "invitation.resolved",
        id,
        resolution: "accepted",
      });

      // A rejected repeat invite must not produce a frame.
      await server()
        .post(`/api/v1/boards/${boardId}/members`)
        .set(auth(owner.token))
        .send({ email: OUTSIDER_EMAIL, role: "MEMBER" })
        .expect(409);
      await sse.none("invitation.created");
    } finally {
      await sse.close();
    }
  });

  it("streams decline and ignores a mention that failed validation", async () => {
    const sse = frameReader(await openReader(decliner.token));
    try {
      await server()
        .post(`/api/v1/boards/${boardId}/members`)
        .set(auth(owner.token))
        .send({ email: DECLINER_EMAIL, role: "MEMBER" })
        .expect(201);
      const created = await sse.next("invitation.created");
      await server()
        .post(`/api/v1/invitations/${created.invitation.id}/decline`)
        .set(auth(decliner.token))
        .expect(200);
      expect(await sse.next("invitation.resolved")).toEqual({
        type: "invitation.resolved",
        id: created.invitation.id,
        resolution: "declined",
      });

      // Mentioning a non-member is rejected before any write; no frame.
      await server()
        .post(`/api/v1/cards/${cardId}/comments`)
        .set(auth(owner.token))
        .send({
          text: `[@Decliner](https://janosik.invalid/mention/${decliner.id})`,
        })
        .expect(400);
      await sse.none("notification.created");
    } finally {
      await sse.close();
    }
    await waitFor(() => realtime.subscriberCount === 0);
  });

  it("closes the stream when the browser session logs out", async () => {
    const sse = frameReader(await openReader(recipient.token));
    await sse.next("keepalive");
    await server()
      .post("/api/v1/auth/logout")
      .set("Cookie", `refresh_token=${recipient.refresh}`)
      .expect(200);
    expect(await sse.ended(5_000)).toBe(true);
  });
});
