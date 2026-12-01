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
import { env } from "@/config/env";
import { KeepAliveScheduler } from "@/realtime/keep-alive";
import { RealtimeService } from "@/realtime/realtime.service";
import { SseConnection, SseFrameStore } from "@/realtime/sse-frames";
import { keepAliveProfile } from "@/realtime/sse-timing";

/**
 * `GET /users/me/events` — the personal inbox stream (INBOX-09).
 *
 * A browser session opens one long-lived stream and receives only its own
 * rows: the service watches `janosik:user:<userId>` and the route refuses a
 * PAT before the stream starts. There is no replay cursor in v1; a reconnect
 * or focus refetch in the client heals a missed frame, and the 30 s poll
 * remains the fallback when the stream is unavailable.
 *
 * The keep-alive tick also re-validates the session (expiry, security stamp,
 * refresh family), so a logout or credential change closes the stream instead
 * of leaving a readable inbox behind.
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
      onClose: () => owner.subscription?.unsubscribe(),
    });
    let subscribing = true;
    let hasSyncError = false;
    let syncError: unknown;
    try {
      owner.subscription = this.stream(user, principal, releaseTracking, () =>
        connection.open(),
      ).subscribe({
        next: (message) => connection.write(message.data),
        error: (error: unknown) => {
          if (subscribing && !connection.responseStarted) {
            hasSyncError = true;
            syncError = error;
            return;
          }
          this.logger.warn(
            `Personal stream for ${user.id} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          connection.end();
        },
        complete: () => connection.end(),
      });
    } catch (error) {
      subscribing = false;
      if (connection.responseStarted || res.headersSent) {
        this.logger.warn(
          `Personal stream setup for ${user.id} failed after headers: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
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
  ): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      const closeStream = (): void => subscriber.complete();
      this.streamClosers.add(closeStream);
      const send = (event: UserSseEvent): void => {
        if (!subscriber.closed)
          subscriber.next({ data: event } as MessageEvent);
      };
      let live: Subscription;
      try {
        live = this.realtime
          .watchUser(user.id)
          .subscribe((event) => send(event));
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
      // An immediate beat doubles as the "stream established" frame; later
      // ticks keep proxies open and close the stream when the session dies.
      send({ type: "keepalive" });
      const keepAlive = new KeepAliveScheduler({
        ...keepAliveProfile(false),
        task: async () => {
          send({ type: "keepalive" });
          let allowed = true;
          try {
            allowed = await this.access.userStreamAllowed(user.id, principal);
          } catch (error) {
            // A transient database error keeps the stream open; the next
            // tick retries instead of disconnecting a healthy reader.
            this.logger.warn(
              `Personal stream check for ${user.id} failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
          if (!allowed) subscriber.complete();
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
