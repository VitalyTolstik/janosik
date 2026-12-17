import {
  Controller,
  Get,
  Logger,
  MessageEvent,
  Res,
  ServiceUnavailableException,
  UseGuards,
  type OnModuleDestroy,
} from "@nestjs/common";
import type { Response } from "express";
import { Observable, type Subscription } from "rxjs";
import type { UserSseEvent } from "@janosik/shared";
import { CurrentPrincipal, SessionOnlyGuard } from "@/auth/auth-principal";
import type { AuthPrincipal } from "@/auth/auth-principal";
import type { AuthUser } from "@/auth/auth.types";
import { CurrentUser } from "@/auth/current-user.decorator";
import { JwtAuthGuard } from "@/auth/jwt-auth.guard";
import { StreamAccessService } from "@/commands/stream-access.service";
import { markRequestLog } from "@/common/request-log";
import { env } from "@/config/env";
import { KeepAliveScheduler } from "@/realtime/keep-alive";
import { RealtimeService } from "@/realtime/realtime.service";
import { SseConnection, SseFrameStore } from "@/realtime/sse-frames";
import { keepAliveProfile } from "@/realtime/sse-timing";

const MAX_PENDING_INBOX_EVENTS = 64;

/**
 * `GET /users/me/events` — the personal inbox stream (INBOX-09).
 *
 * A browser session opens one long-lived stream and receives only its own
 * rows: the service watches `janosik:user:<userId>` and the route refuses a
 * PAT before the stream starts. There is no replay cursor in v1; a reconnect
 * or focus refetch in the client heals a missed frame, and the 30 s poll
 * remains the fallback when the stream is unavailable.
 *
 * A fresh session check gates each batch of inbox events and every later
 * keep-alive. A closed stream reconnects and refetches the inbox.
 */
@Controller("users/me")
@UseGuards(JwtAuthGuard, SessionOnlyGuard)
export class UserEventsController implements OnModuleDestroy {
  private readonly logger = new Logger(UserEventsController.name);
  private readonly keepAlives = new Set<KeepAliveScheduler>();
  private readonly streamClosers = new Set<() => void>();

  constructor(
    private readonly realtime: RealtimeService,
    private readonly access: StreamAccessService,
    private readonly frames: SseFrameStore,
  ) {}

  /** Stop every stream and timer before Nest closes (rolling restart). */
  onModuleDestroy(): void {
    for (const keepAlive of this.keepAlives) keepAlive.stop();
    this.keepAlives.clear();
    for (const close of [...this.streamClosers]) close();
    this.streamClosers.clear();
  }

  @Get("events")
  events(
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @CurrentPrincipal() principal: AuthPrincipal | undefined,
  ): void {
    // Admit the stream or refuse it politely: a long-lived connection per
    // tab still counts against the global and per-user SSE ceilings.
    const admission = this.realtime.reserveUserSubscriber(user.id);
    if (!admission.ok) {
      markRequestLog(res, { code: "stream_capacity", journalLevel: "warn" });
      res.setHeader("Retry-After", "5");
      throw new ServiceUnavailableException({
        message: `Too many live streams (${admission.reason} limit ${admission.limit})`,
      });
    }
    this.serve(user, principal, admission.release, res);
  }

  /** Start one admitted stream and own its response/lifecycle wiring. */
  private serve(
    user: AuthUser,
    principal: AuthPrincipal | undefined,
    releaseTracking: () => void,
    res: Response,
  ): void {
    // A holder rather than a `let`: the close listener is attached before
    // `subscribe()` returns, and a synchronous source can close the writer in
    // the same tick.
    const owner: { subscription?: Subscription } = {};
    const connection = new SseConnection(res, {
      frames: this.frames,
      maxBufferBytes: env.SSE_MAX_BUFFER_BYTES,
      slowCloseMs: env.SSE_SLOW_CLOSE_MS,
      onSlowConsumer: () =>
        markRequestLog(res, { code: "slow_consumer", journalLevel: "warn" }),
      onClose: () => owner.subscription?.unsubscribe(),
    });
    let subscribing = true;
    let hasSyncError = false;
    let syncError: unknown;
    try {
      owner.subscription = this.stream(
        user,
        principal,
        releaseTracking,
        () => connection.open(),
        () => {
          // Drop pending frames before ending the response.
          connection.dispose();
          res.end();
        },
      ).subscribe({
        next: (message) => connection.write(message.data),
        error: (error: unknown) => {
          if (subscribing && !connection.responseStarted) {
            hasSyncError = true;
            syncError = error;
            return;
          }
          markRequestLog(res, {
            code: "transfer_failed",
            journalLevel: "error",
          });
          connection.end();
        },
        complete: () => connection.end(),
      });
    } catch (error) {
      subscribing = false;
      if (connection.responseStarted || res.headersSent) {
        markRequestLog(res, { code: "transfer_failed", journalLevel: "error" });
        connection.end();
        releaseTracking();
        return;
      }
      connection.dispose();
      releaseTracking();
      throw error;
    }
    subscribing = false;
    if (hasSyncError) {
      if (res.headersSent) {
        connection.end();
        releaseTracking();
        return;
      }
      connection.dispose();
      releaseTracking();
      throw syncError;
    }
    if (connection.isClosed) owner.subscription.unsubscribe();
  }

  private stream(
    user: AuthUser,
    principal: AuthPrincipal | undefined,
    releaseTracking: () => void,
    onOpen: () => void,
    abortResponse: () => void,
  ): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      const closeStream = (): void => subscriber.complete();
      this.streamClosers.add(closeStream);
      const send = (event: UserSseEvent): void => {
        if (!subscriber.closed)
          subscriber.next({ data: event } as MessageEvent);
      };
      const pending: UserSseEvent[] = [];
      let opened = false;
      let checking = false;
      let heartbeat = false;
      const abort = (): void => {
        abortResponse();
        subscriber.complete();
      };
      const drain = async (): Promise<void> => {
        if (!opened || checking) return;
        checking = true;
        try {
          while (!subscriber.closed && (heartbeat || pending.length > 0)) {
            // Events arriving during this check belong to the next batch.
            const events = pending.splice(0);
            const sendHeartbeat = heartbeat;
            heartbeat = false;
            if (!(await this.access.userStreamAllowed(user.id, principal))) {
              if (!subscriber.closed) abort();
              return;
            }
            for (const event of events) send(event);
            if (sendHeartbeat) send({ type: "keepalive" });
          }
        } catch {
          this.logger.warn({ event: "inbox_stream_access_check_failed" });
          if (!subscriber.closed) abort();
        } finally {
          checking = false;
        }
      };
      let live: Subscription;
      try {
        live = this.realtime.watchUser(user.id).subscribe((event) => {
          if (pending.length >= MAX_PENDING_INBOX_EVENTS) {
            abort();
            return;
          }
          pending.push(event);
          void drain();
        });
      } catch (error) {
        this.streamClosers.delete(closeStream);
        releaseTracking();
        subscriber.error(error);
        return;
      }
      try {
        onOpen();
      } catch (error) {
        live.unsubscribe();
        this.streamClosers.delete(closeStream);
        releaseTracking();
        subscriber.error(error);
        return;
      }
      // The first heartbeat confirms the stream is open and carries no inbox data.
      send({ type: "keepalive" });
      opened = true;
      if (pending.length > 0) void drain();
      const keepAlive = new KeepAliveScheduler({
        ...keepAliveProfile(false),
        task: () => {
          heartbeat = true;
          return drain();
        },
      });
      this.keepAlives.add(keepAlive);
      keepAlive.start();
      return () => {
        this.streamClosers.delete(closeStream);
        keepAlive.stop();
        this.keepAlives.delete(keepAlive);
        live.unsubscribe();
        releaseTracking();
      };
    });
  }
}
