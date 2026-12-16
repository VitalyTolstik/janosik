import { INestApplication } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { Test } from "@nestjs/testing";
import { argon2id, hash as argonHash } from "argon2";
import request from "supertest";
import { AppModule } from "@/app.module";
import { AdminService } from "@/admin/admin.service";
import { ExportsService } from "@/admin/exports.service";
import { StorageService } from "@/attachments/storage.service";
import { MaintenanceService } from "@/ops/maintenance.service";
import { readFile } from "node:fs/promises";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { WritePolicyDenied } from "@/common/write-policy";
import { wipeAll } from "./support/wipe";

const OWNER_EMAIL = "queues-owner@example.com";
const OWNER_PASSWORD = "owner correct horse battery";
const USER_EMAIL = "queues-user@example.com";

/**
 * Background queues over HTTP (TASK-68/71/73): running a maintenance sweep,
 * requesting a data export (small account → built inline) and downloading its
 * artifact, plus the queue-dashboard ticket being disabled by default.
 */
describe("Admin queues (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ownerToken: string;
  let userId: string;

  const server = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);

    await wipeAll(prisma);

    await prisma.adminUser.create({
      data: {
        email: OWNER_EMAIL,
        role: "OWNER",
        passwordHash: await argonHash(OWNER_PASSWORD, { type: argon2id }),
      },
    });
    userId = (
      await prisma.user.create({
        data: { email: USER_EMAIL },
        select: { id: true },
      })
    ).id;

    ownerToken = (
      await server()
        .post("/api/v1/admin/auth/login")
        .send({ email: OWNER_EMAIL, password: OWNER_PASSWORD })
        .expect(200)
    ).body.accessToken;
  });

  afterAll(async () => {
    await app.close();
  });

  it("runs a maintenance sweep on demand", async () => {
    const res = await server()
      .post("/api/v1/admin/maintenance/run")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ job: "all" })
      .expect(200);
    expect(res.body.queued).toBe(false);
    expect(Array.isArray(res.body.results)).toBe(true);
    expect(res.body.results.length).toBeGreaterThan(0);
  });

  it("retains open and recent agent data and removes it when its board is purged (M23)", async () => {
    const live = await prisma.board.create({
      data: {
        title: "Live retention fixture",
        members: { create: { userId, role: "ADMIN", acceptedAt: new Date() } },
      },
    });
    const purged = await prisma.board.create({
      data: { title: "Expired board fixture", deletedAt: new Date(0) },
    });
    const old = new Date(0);
    const recent = new Date();
    const future = new Date(Date.now() + 60_000);
    const agent = { userId, apiTokenId: "retention-token", boardId: live.id };
    const approval = {
      boardId: live.id,
      requestedBy: userId,
      requestedByTokenId: agent.apiTokenId,
      summary: "Retention fixture",
      kind: "destructive",
      actionType: "DELETE_CARD",
      plan: {},
      planHash: "retention-plan",
      createdAt: old,
      expiresAt: old,
    };
    await prisma.agentSession.createMany({
      data: [
        { ...agent, id: "old-session", status: "completed", endedAt: old },
        {
          ...agent,
          id: "recent-session",
          status: "cancelled",
          endedAt: recent,
          startedAt: old,
        },
        { ...agent, id: "open-session", startedAt: old, lastHeartbeatAt: old },
        { ...agent, boardId: purged.id, id: "purged-session" },
      ],
    });
    await prisma.approvalRequest.createMany({
      data: [
        { ...approval, id: "old-rejected", status: "rejected", decidedAt: old },
        { ...approval, id: "old-expired", status: "expired" },
        {
          ...approval,
          id: "old-cancelled",
          status: "cancelled",
          decidedAt: old,
        },
        {
          ...approval,
          id: "old-consumed",
          status: "consumed",
          consumedAt: old,
        },
        {
          ...approval,
          id: "recent-consumed",
          status: "consumed",
          decidedAt: old,
          consumedAt: recent,
        },
        {
          ...approval,
          id: "recent-cancelled",
          status: "cancelled",
          decidedAt: recent,
        },
        { ...approval, id: "stale-pending" },
        {
          ...approval,
          id: "stale-approved",
          status: "approved",
          decidedAt: old,
        },
        { ...approval, id: "recent-lapsed", expiresAt: recent },
        { ...approval, id: "pending", expiresAt: future },
        {
          ...approval,
          id: "approved",
          status: "approved",
          decidedAt: old,
          expiresAt: future,
        },
        {
          ...approval,
          boardId: purged.id,
          id: "purged-approval",
          expiresAt: future,
        },
      ],
    });
    const run = async (job: string, removed: number) => {
      const res = await server()
        .post("/api/v1/admin/maintenance/run")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ job })
        .expect(200);
      expect(res.body.results).toEqual([{ job, removed }]);
    };
    await run("sweep-agent-sessions", 1);
    await run("sweep-approvals", 6);
    await run("sweep-agent-sessions", 0);
    expect(
      await prisma.approvalRequest.findUnique({
        where: { id: "recent-lapsed" },
      }),
    ).toMatchObject({ status: "expired" });
    await run("sweep-approvals", 0);
    expect(
      await prisma.agentSession.findUnique({ where: { id: "purged-session" } }),
    ).not.toBeNull();
    expect(
      await prisma.approvalRequest.findUnique({
        where: { id: "purged-approval" },
      }),
    ).not.toBeNull();
    expect(
      await prisma.activity.count({
        where: {
          boardId: live.id,
          type: "approval_expired",
          details: { path: ["approvalId"], equals: "recent-lapsed" },
        },
      }),
    ).toBe(1);
    await run("purge-soft-deleted", 1);
    expect(
      await prisma.board.findUnique({ where: { id: purged.id } }),
    ).toBeNull();
    expect(
      await prisma.agentSession.count({ where: { boardId: purged.id } }),
    ).toBe(0);
    expect(
      await prisma.approvalRequest.count({ where: { boardId: purged.id } }),
    ).toBe(0);
    expect(
      (await prisma.agentSession.findMany({ where: { boardId: live.id } }))
        .map(({ id }) => id)
        .sort(),
    ).toEqual(["open-session", "recent-session"]);
    expect(
      (await prisma.approvalRequest.findMany({ where: { boardId: live.id } }))
        .map(({ id }) => id)
        .sort(),
    ).toEqual([
      "approved",
      "pending",
      "recent-cancelled",
      "recent-consumed",
      "recent-lapsed",
    ]);
  });

  it("rejects an unknown maintenance job", async () => {
    await server()
      .post("/api/v1/admin/maintenance/run")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ job: "nope" })
      .expect(400);
  });

  it("builds a small export inline and serves the artifact", async () => {
    const created = await server()
      .post(`/api/v1/admin/users/${userId}/export`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .expect(201);
    expect(created.body.status).toBe("ready");

    const download = await server()
      .get(`/api/v1/admin/exports/${created.body.id}/download`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .expect(200);
    expect(download.headers["content-disposition"]).toContain("attachment");

    const list = await server()
      .get("/api/v1/admin/exports")
      .set("Authorization", `Bearer ${ownerToken}`)
      .expect(200);
    expect(list.body.length).toBeGreaterThan(0);
  });

  it("keeps the previous export when the requester loses OWNER during the build", async () => {
    const exports = app.get(ExportsService);
    const admin = app.get(AdminService);
    const storage = app.get(StorageService);
    const personal = await exports.request(userId, USER_EMAIL);
    const previous = await exports.download(personal.id);
    const original = await readFile(previous.absPath);
    const list = async () =>
      (await storage.listBlobs())
        .filter(({ name }) => name.startsWith("export-"))
        .map(({ name }) => name)
        .sort();
    const before = await list();
    const requester = await prisma.adminUser.create({
      data: { email: USER_EMAIL, passwordHash: "unused", role: "OWNER" },
    });
    const pending = await prisma.dataExport.create({
      data: {
        userId,
        userEmail: USER_EMAIL,
        filename: "pending.json",
        requestedByAdminId: requester.id,
        createdBy: USER_EMAIL,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const build = admin.buildUserBundle.bind(admin);
    const spy = jest
      .spyOn(admin, "buildUserBundle")
      .mockImplementationOnce(async (id) => {
        const bundle = await build(id);
        await prisma.adminUser.update({
          where: { id: requester.id },
          data: { role: "OPERATOR" },
        });
        return bundle;
      });
    try {
      await expect(exports.build(pending.id)).resolves.toBe("job_skipped");
      await expect(exports.build(pending.id)).resolves.toBe("job_skipped");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(
        await readFile((await exports.download(personal.id)).absPath),
      ).toEqual(original);
      expect(await list()).toEqual(before);
      expect((await exports.row(pending.id)).status).toBe("failed");
      await expect(exports.request(userId, USER_EMAIL)).resolves.toMatchObject({
        status: "ready",
      });
    } finally {
      spy.mockRestore();
      await prisma.dataExport.deleteMany({ where: { id: pending.id } });
      await prisma.adminUser.delete({ where: { id: requester.id } });
    }
  });

  it("rolls back a policy refusal at publication and releases the pending export", async () => {
    const exports = app.get(ExportsService);
    const previous = await exports.request(userId, USER_EMAIL);
    const file = await exports.download(previous.id);
    const bytes = await readFile(file.absPath);
    const direct = jest.fn(
      async (
        tx: Prisma.TransactionClient,
        intent: { exportId: string; status: string },
      ) => {
        if (intent.status !== "ready") return;
        await tx.dataExport.update({
          where: { id: intent.exportId, status: "ready" },
          data: { filename: "transient" },
        });
        throw new WritePolicyDenied("denied");
      },
    );
    const service = new ExportsService(
      prisma,
      app.get(AdminService),
      app.get(StorageService),
      undefined,
      undefined,
      { direct } as never,
    );
    await expect(service.request(userId, USER_EMAIL)).rejects.toThrow(
      WritePolicyDenied,
    );
    const calls = direct.mock.calls.map(([, intent]) => intent);
    const id = calls[0].exportId;
    expect(calls.map((intent) => [intent.exportId, intent.status])).toEqual([
      [id, "pending"],
      [id, "ready"],
      [id, "failed"],
    ]);
    expect(
      await prisma.dataExport.findUniqueOrThrow({ where: { id } }),
    ).toMatchObject({
      status: "failed",
      storedName: null,
      filename: `janosik-user-${userId}.json`,
    });
    expect(
      await readFile((await exports.download(previous.id)).absPath),
    ).toEqual(bytes);
    expect((await exports.request(userId, USER_EMAIL)).status).toBe("ready");
  });

  it("publishes one export for a duplicate delivery and ignores a late failure", async () => {
    const exports = app.get(ExportsService);
    const admin = app.get(AdminService);
    const pending = await prisma.dataExport.create({
      data: {
        userId,
        userEmail: USER_EMAIL,
        filename: "pending.json",
        requestedByUserId: userId,
        createdBy: USER_EMAIL,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    let started!: () => void;
    let fail!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const finishing = new Promise<void>((resolve) => {
      fail = resolve;
    });
    const spy = jest
      .spyOn(admin, "buildUserBundle")
      .mockImplementationOnce(async () => {
        started();
        await finishing;
        throw new Error("late failure");
      });
    try {
      const delayed = exports.build(pending.id);
      await entered;
      await expect(exports.build(pending.id)).resolves.toBe("job_completed");
      fail();
      await expect(delayed).resolves.toBe("job_skipped");
      await expect(exports.build(pending.id)).resolves.toBe("job_skipped");
      expect(spy).toHaveBeenCalledTimes(2);
      expect((await exports.row(pending.id)).status).toBe("ready");
      expect(
        (await readFile((await exports.download(pending.id)).absPath)).length,
      ).toBeGreaterThan(0);
    } finally {
      fail();
      spy.mockRestore();
    }
  });

  it("removes an expired export's committed artifact exactly once", async () => {
    const exports = app.get(ExportsService);
    const maintenance = app.get(MaintenanceService);
    const expired = await exports.request(userId, USER_EMAIL);
    const file = await exports.download(expired.id);
    await prisma.dataExport.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(0) },
    });
    const current = await prisma.dataExport.create({
      data: {
        userId,
        userEmail: USER_EMAIL,
        filename: "pending.json",
        requestedByUserId: userId,
        createdBy: USER_EMAIL,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    try {
      await expect(maintenance.sweepExports()).resolves.toBe(1);
      await expect(maintenance.sweepExports()).resolves.toBe(0);
      expect(
        await prisma.dataExport.findUnique({ where: { id: expired.id } }),
      ).toBeNull();
      await expect(readFile(file.absPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect((await exports.row(current.id)).status).toBe("pending");
    } finally {
      await prisma.dataExport.deleteMany({ where: { id: current.id } });
    }
  });

  it("erases a user's data exports on GDPR delete (TASK-148)", async () => {
    await server()
      .post(`/api/v1/admin/users/${userId}/export`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .expect(201);
    expect(
      await prisma.dataExport.count({ where: { userId } }),
    ).toBeGreaterThan(0);

    await server()
      .delete(`/api/v1/admin/users/${userId}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .expect(200);

    // The rows and their artifacts must not outlive the erased account.
    expect(await prisma.dataExport.count({ where: { userId } })).toBe(0);
  });

  it("404s the queue ticket while the dashboard is disabled", async () => {
    await server()
      .post("/api/v1/admin/queue-ticket")
      .set("Authorization", `Bearer ${ownerToken}`)
      .expect(404);
  });
});
