import { EventEmitter } from "node:events";
import type { Response } from "express";
import type { UserSseEvent } from "@janosik/shared";
import { Subject } from "rxjs";
import type { AuthPrincipal } from "@/auth/auth-principal";
import type { AuthUser } from "@/auth/auth.types";
import type { StreamAccessService } from "@/commands/stream-access.service";
import type { RealtimeService } from "@/realtime/realtime.service";
import { SseFrameStore } from "@/realtime/sse-frames";
import { UserEventsController } from "./user-events.controller";

function inboxStream(check: () => Promise<boolean>) {
  const events = new Subject<UserSseEvent>();
  const release = jest.fn();
  const response = Object.assign(new EventEmitter(), {
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
    write: jest.fn<boolean, [Buffer | string]>(() => true),
    end: jest.fn(),
  });
  const principal: AuthPrincipal = { via: "jwt" };
  const allowed = jest.fn(check);
  const controller = new UserEventsController(
    {
      reserveUserSubscriber: () => ({ ok: true, release }),
      watchUser: () => events,
    } as unknown as RealtimeService,
    { userStreamAllowed: allowed } as unknown as StreamAccessService,
    new SseFrameStore(),
  );
  controller.events(
    response as unknown as Response,
    { id: "inbox-user" } as AuthUser,
    principal,
  );
  const event = (id: string) =>
    events.next({ type: "notification.read", id, unreadCount: 0 });
  const body = () =>
    response.write.mock.calls.map(([chunk]) => chunk.toString()).join("");
  return { allowed, body, controller, event, principal, release, response };
}

describe("personal inbox stream access", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("rechecks events that arrive during an earlier authorization check", async () => {
    let resolveFirst!: (allowed: boolean) => void;
    const first = new Promise<boolean>((resolve) => {
      resolveFirst = resolve;
    });
    const check = jest.fn(async () => false).mockReturnValueOnce(first);
    const stream = inboxStream(check);
    try {
      stream.event("allowed-event");
      stream.event("pending-event");
      expect(stream.allowed).toHaveBeenCalledWith(
        "inbox-user",
        stream.principal,
      );
      expect(stream.body()).not.toContain("allowed-event");

      resolveFirst(true);
      await jest.advanceTimersByTimeAsync(0);
      expect(stream.allowed).toHaveBeenCalledTimes(2);
      expect(stream.body()).toContain("allowed-event");
      expect(stream.body()).not.toContain("pending-event");
      expect(stream.response.end).toHaveBeenCalledTimes(1);
      expect(stream.release).toHaveBeenCalledTimes(1);
    } finally {
      stream.controller.onModuleDestroy();
    }
  });

  it("discards buffered frames when session validation fails", async () => {
    const check = jest
      .fn(async () => true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error("offline"));
    const stream = inboxStream(check);
    try {
      stream.response.write.mockReturnValueOnce(false);
      stream.event("network-frame");
      await jest.advanceTimersByTimeAsync(0);
      stream.event("buffered-frame");
      await jest.advanceTimersByTimeAsync(0);
      expect(stream.body()).toContain("network-frame");
      expect(stream.body()).not.toContain("buffered-frame");
      stream.event("undelivered-event");
      await jest.advanceTimersByTimeAsync(0);
      stream.response.emit("drain");
      expect(stream.body()).not.toContain("buffered-frame");
      expect(stream.body()).not.toContain("undelivered-event");
      expect(stream.response.end).toHaveBeenCalledTimes(1);
      expect(stream.release).toHaveBeenCalledTimes(1);
    } finally {
      stream.controller.onModuleDestroy();
    }
  });
});
