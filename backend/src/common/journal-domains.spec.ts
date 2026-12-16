import type { Request, Response } from "express";
import { journalFacts, type JournalEntityKind } from "@janosik/shared";
import { InvitationsService } from "@/invitations/invitations.service";
import { ShareService } from "@/share/share.service";
import { ApiTokenService } from "@/auth/api-token.service";
import { AuthService } from "@/auth/auth.service";
import { AdminService } from "@/admin/admin.service";
import {
  currentJournalCapture,
  requestContext,
  type JournalCapture,
} from "./request-context";
import { adminEntityKind } from "./journal-domains";
import {
  entityRef,
  JournalLinks,
  requestLinks,
  responseLinks,
} from "./journal-entities";
import type { LoggedRequest, RequestLogEntry } from "./request-log";

function request(route: string, params: Record<string, string> = {}) {
  return {
    headers: {},
    route: { path: "/api/v1/" + route },
    params,
  } as unknown as LoggedRequest;
}
function entry(route: string, status: number, method = "GET"): RequestLogEntry {
  return {
    event: "request",
    method,
    path: "/",
    status,
    requestId: "req",
    actorType: "anonymous",
    durationMs: 2,
    context: { route },
  };
}
function capture(work: () => Promise<unknown>) {
  return new Promise<JournalCapture>((resolve, reject) => {
    requestContext(
      { headers: {} } as Request,
      { setHeader: jest.fn() } as unknown as Response,
      () => {
        const snapshot = currentJournalCapture()!;
        work().then(() => resolve(snapshot), reject);
      },
    );
  });
}
function refsOf(links: JournalLinks | JournalCapture) {
  return Array.from(("refs" in links ? links.refs : links.entities).values());
}

describe("verified domain history", () => {
  it.each<[string, string, unknown, JournalEntityKind[]]>([
    [
      "admin/users/:id/detail",
      "",
      {
        user: { id: "u" },
        memberships: [{ id: "pending", boardId: "b", acceptedAt: null }],
        createdCards: [{ id: "card", boardId: "b", columnId: "col" }],
        recentCommands: [{ id: "cmd", auditId: "a" }],
        tokens: [{ id: "pat", token: "jnk_private" }],
      },
      [
        "user",
        "member",
        "invitation",
        "card",
        "column",
        "board",
        "command",
        "audit",
        "token",
      ],
    ],
    [
      "admin/entities/:entity",
      "checklistItems",
      {
        items: [
          {
            id: "item",
            checklistId: "checklist",
            cardId: "card",
            text: "private",
          },
        ],
      },
      ["item", "checklist", "card"],
    ],
    [
      "admin/entities/:entity",
      "audit",
      {
        items: [
          {
            id: "audit",
            adminId: "admin",
            details: { id: "secret" },
            targetType: "user",
            targetId: "secret",
            targetExists: false,
          },
        ],
      },
      ["audit", "admin"],
    ],
    [
      "admin/search",
      "",
      {
        boards: [{ id: "board", title: "private" }],
        comments: [{ id: "comment", authorId: "u" }],
      },
      ["board", "comment", "user"],
    ],
    [
      "admin/boards/:id/meta",
      "",
      {
        board: { id: "board" },
        members: [{ id: "member", userId: "u" }],
        epics: [{ id: "epic" }],
      },
      ["member", "board", "user", "epic"],
    ],
    [
      "admin/exports",
      "",
      [{ id: "export", userId: "u", filename: "private" }],
      ["export", "user"],
    ],
    [
      "admin/email-templates",
      "",
      [{ key: "registration", bodyHtml: "private" }],
      ["template"],
    ],
    [
      "admin/announcements",
      "",
      [{ id: "ann", body: "private" }],
      ["announcement"],
    ],
    [
      "announcements/active",
      "",
      [{ id: "ann", body: "private" }],
      ["announcement"],
    ],
    [
      "agents/overview",
      "",
      {
        section: "approvals",
        items: [
          {
            id: "a",
            boardId: "b",
            cardId: "c",
            requestedByTokenId: "pat",
            planHash: "secret-plan",
            agentSessionId: "s",
            plan: { commands: [{ id: "secret" }] },
          },
        ],
      },
      ["approval", "board", "card", "token", "plan", "session"],
    ],
    [
      "boards/:id/runs/:runId",
      "",
      {
        run: { id: "r", approvalId: "a", planHash: "secret-plan" },
        commands: [{ commandId: "cmd", action: { description: "private" } }],
        preimages: { cardId: "secret" },
      },
      ["run", "approval", "plan", "command"],
    ],
    [
      "users/me/notifications",
      "",
      {
        items: [
          {
            id: "n",
            cardId: "card",
            boardId: "b",
            cardIssueKey: "JC-9",
            data: { token: "private" },
          },
        ],
      },
      ["card", "board", "notification"],
    ],
    [
      "boards/:id/shares",
      "",
      [{ id: "share", boardId: "board", token: "jnk_private" }],
      ["share", "board"],
    ],
    [
      "users/me/tokens",
      "",
      { apiToken: { id: "pat", boardId: "board" }, token: "jnk_private" },
      ["board", "token"],
    ],
  ])(
    "traverses only the known %s %s projection",
    (route, entity, value, kinds) => {
      const refs = refsOf(responseLinks(request(route, { entity }), value));
      expect(new Set(refs.map((r) => r.kind))).toEqual(new Set(kinds));
      expect(JSON.stringify(refs)).not.toMatch(/secret|jnk_|private/);
      expect(
        refs.some((row) => row.ref === entityRef(row.kind, "secret")),
      ).toBe(false);
    },
  );

  it("does not accept prototype keys or identifiers from unconfirmed responses", () => {
    expect(adminEntityKind("__proto__")).toBeUndefined();
    const route = "admin/users/:id/impersonate";
    const req = request(route, { id: "victim" });
    const hypothetical = responseLinks(req, { user: { id: "victim" } });
    expect(
      refsOf(requestLinks(req, entry(route, 403, "POST"), hypothetical)),
    ).toEqual([]);
    expect(
      refsOf(requestLinks(req, entry(route, 204, "DELETE"), hypothetical)),
    ).toEqual([]);
  });

  it("retains verified PAT and operator identity on a scope denial, without promoting the attempted board", () => {
    const route = "boards/:id/approvals";
    const req = request(route, { id: "victim" });
    req.auth = {
      via: "pat",
      apiTokenId: "token",
      agentSessionId: "session",
      tokenIdentity: {
        effectiveTokenScope: "observer",
        readOnly: true,
        journalRead: false,
        name: "private",
      } as never,
    };
    const log = entry(route, 403);
    const refs = refsOf(requestLinks(req, log, new JournalLinks()));
    expect(refs.map((r) => r.kind).sort()).toEqual(["session", "token"]);
    expect(log.context).toMatchObject({
      permission: "observer",
      journalRead: false,
      readOnly: true,
    });
    expect(JSON.stringify(log)).not.toContain("private");
    const acting = request("users/me");
    acting.user = { id: "u" } as LoggedRequest["user"];
    acting.auth = {
      via: "jwt",
      impersonatedBy: "a",
      sessionFamilyId: "family",
    };
    const links = refsOf(
      requestLinks(
        acting,
        { ...entry("users/me", 200), actorId: "a", actorType: "admin" },
        new JournalLinks(),
      ),
    );
    expect(links).toHaveLength(3);
    expect(links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "admin", role: "actor" }),
        expect.objectContaining({ kind: "session", role: "actor" }),
        expect.objectContaining({ kind: "user", role: "scope" }),
      ]),
    );
  });

  it("does not identify the owner of a submitted email address on a refused login", async () => {
    const auth = Object.assign(Object.create(AuthService.prototype) as object, {
      prisma: { user: { findUnique: jest.fn().mockResolvedValue(null) } },
      burnPasswordTime: jest.fn(),
      loginBackoff: { assertNotLocked: jest.fn(), recordFailure: jest.fn() },
    }) as unknown as AuthService;
    const trace = await capture(() =>
      expect(
        auth.login({ email: "secret@example.org", password: "private" }),
      ).rejects.toMatchObject({ status: 401 }),
    );
    expect(trace.entities.size).toBe(0);
    expect(trace.facts).toEqual({ authMethod: "password" });
  });

  it("distinguishes a revoked credential from an unknown one without identifying the owner", async () => {
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({
        id: "pat",
        revokedAt: new Date(),
        name: "private",
        user: { id: "owner" },
      })
      .mockResolvedValueOnce(null);
    const service = new ApiTokenService(
      { apiToken: { findUnique } } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const rejected = () =>
      expect(
        service.authenticate("jnk_private", { fresh: true }),
      ).rejects.toMatchObject({ status: 401 });
    const trace = await capture(rejected);
    expect(trace.facts).toMatchObject({
      authMethod: "token",
      phase: "revoked",
    });
    expect(refsOf(trace).map((r) => r.kind)).toEqual(["token"]);
    expect(JSON.stringify([...trace.entities])).not.toContain("private");
    const unknown = await capture(rejected);
    expect(unknown.entities.size).toBe(0);
  });

  it("links a rotated refresh session family to the confirmed logout without copying the cookie", async () => {
    const tx = {
      refreshToken: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: "r", userId: "u", familyId: "family" }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $queryRaw: jest.fn(),
    };
    const auth = Object.assign(Object.create(AuthService.prototype) as object, {
      prisma: { ...tx, $transaction: (fn: (db: unknown) => unknown) => fn(tx) },
    }) as unknown as AuthService;
    const trace = await capture(() =>
      auth.logout("never-copy-this-private-cookie"),
    );
    expect(trace.facts.phase).toBe("revoked");
    expect(
      refsOf(trace)
        .filter((r) => r.kind === "session")
        .map((r) => r.ref),
    ).toEqual([entityRef("session", "r"), entityRef("session", "family")]);
    expect(JSON.stringify([...trace.entities])).not.toContain("private");
  });

  it("links an expired verification code only to its authenticated owner-side attempt", async () => {
    const auth = Object.assign(Object.create(AuthService.prototype) as object, {
      prisma: {
        user: {
          findUnique: jest.fn().mockResolvedValue({ emailVerifiedAt: null }),
        },
        emailVerificationCode: {
          findFirst: jest.fn().mockResolvedValue({
            id: "code-row",
            expiresAt: new Date(1),
            consumedAt: null,
            codeHash: "private",
          }),
        },
      },
    }) as unknown as AuthService;
    const trace = await capture(() =>
      expect(
        auth.verifyEmail("user", { code: "123456" }),
      ).rejects.toMatchObject({ status: 400 }),
    );
    expect(trace.facts.phase).toBe("expired");
    expect(refsOf(trace).map((r) => r.kind)).toEqual(["authCode"]);
    expect(JSON.stringify([...trace.entities])).not.toMatch(/private|123456/);
  });

  it("retains a verified pending membership on decline and has no target on an unknown replay", async () => {
    const invitation = {
      id: "i",
      boardId: "board",
      role: "MEMBER",
      expiresAt: null,
    };
    const tx = {
      boardMember: {
        findFirst: jest.fn().mockResolvedValue(invitation),
        delete: jest.fn(),
      },
      activity: { create: jest.fn() },
      notificationMail: { deleteMany: jest.fn() },
    };
    const service = new InvitationsService(
      tx as never,
      {
        run: (_id: string, work: (db: unknown) => unknown) => work(tx),
      } as never,
      { publishUser: jest.fn() } as never,
    );
    const trace = await capture(() => service.decline("user", "i"));
    expect(trace.facts).toMatchObject({
      phase: "declined",
      role: "member",
      expires: false,
    });
    expect(
      refsOf(trace)
        .map((r) => r.kind)
        .sort(),
    ).toEqual(["board", "invitation", "member"]);
    tx.boardMember.findFirst.mockResolvedValue(null);
    const replay = await capture(() =>
      expect(service.decline("user", "i")).rejects.toMatchObject({
        status: 404,
      }),
    );
    expect(replay.entities.size).toBe(0);
  });

  it("distinguishes refreshed snapshot generations without retaining a token or changing public denial", async () => {
    const findUnique = jest.fn();
    const service = new ShareService(
      { boardShare: { findUnique } } as never,
      {} as never,
      {} as never,
      {} as never,
      { isEnabled: () => true } as never,
      {} as never,
      {} as never,
    );
    const share = {
      id: "share",
      boardId: "board",
      token: "jnk_private",
      mode: "snapshot",
      includeComments: true,
      includeAttachments: false,
      snapshotHasComments: true,
      expiresAt: null,
      revokedAt: null,
    };
    const traces = [];
    for (const n of [1, 2]) {
      findUnique.mockResolvedValue({
        ...share,
        snapshotTakenAt: new Date(100 + n),
        snapshotVersion: n,
      });
      const trace = await capture(() => service.resolveToken("jnk_private"));
      expect(trace.facts).toMatchObject({
        variant: "snapshot",
        comments: true,
        attachments: false,
        revision: n,
      });
      expect(JSON.stringify(refsOf(trace))).not.toContain("private");
      traces.push(refsOf(trace).find((r) => r.kind === "snapshot")!.ref);
    }
    expect(new Set(traces).size).toBe(2);
    findUnique.mockResolvedValue({ ...share, revokedAt: new Date() });
    const rejected = await capture(() =>
      expect(service.resolveToken("jnk_private")).rejects.toMatchObject({
        status: 404,
      }),
    );
    expect(rejected.facts.phase).toBe("revoked");
    findUnique.mockResolvedValue(null);
    const unknown = await capture(() =>
      expect(service.resolveToken("missing")).rejects.toMatchObject({
        status: 404,
      }),
    );
    expect(unknown.entities.size).toBe(0);
  });

  it("links only verified targets of an administrative bulk action and the committed audit records", async () => {
    const service = Object.assign(
      Object.create(AdminService.prototype) as object,
      {
        setDeletedAt: jest
          .fn()
          .mockResolvedValueOnce(true)
          .mockRejectedValueOnce(new Error("not found")),
        prisma: {
          adminAuditLog: {
            create: jest
              .fn()
              .mockResolvedValueOnce({ id: "audit-1" })
              .mockResolvedValueOnce({ id: "audit-2" }),
          },
        },
        invalidateMetrics: jest.fn(),
      },
    ) as unknown as AdminService;
    const trace = await capture(() =>
      service.bulkEntity("cards", ["c", "missing"], "delete", {
        id: "a",
        email: "secret@example.org",
      } as never),
    );
    expect(trace.facts).toMatchObject({
      scope: "bulk",
      phase: "partial",
      total: 2,
      skipped: 1,
      affected: 1,
    });
    expect(
      refsOf(trace)
        .map((r) => r.kind)
        .sort(),
    ).toEqual(["audit", "audit", "card"]);
    expect(refsOf(trace).find((r) => r.kind === "card")?.ref).toBe(
      entityRef("card", "c"),
    );
  });

  it("allows categories and booleans but never arbitrary setting names, values or extra fields", () => {
    expect(
      journalFacts({
        changedFields: ["expiry", "password", "expiry", "private"] as never,
        readOnly: false,
        versionAfter: 3,
        versionBefore: -1,
        phase: "private" as never,
      }),
    ).toEqual({ changedFields: ["expiry"], readOnly: false, versionAfter: 3 });
  });
});
