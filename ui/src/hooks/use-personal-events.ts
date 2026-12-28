import { useEffect, useRef } from "react";
import type { UserSseEvent } from "@janosik/shared";
import { useAuth } from "@/auth/AuthContext";
import { onInboxRefresh } from "@/utils/inbox-summary-events";
import { localTransport } from "@/utils/transport-readiness";

/**
 * Subscribe a surface to the shared personal inbox stream (INBOX-09).
 *
 * The connection module and the board SSE reader are loaded lazily, so a
 * signed-out boot or a build without a backend never pays for either. The
 * callbacks live in refs: a component re-render (a new row, a new tab) must
 * not tear down and re-open the one shared connection.
 * On desktop only the current snapshot owner supplies `onReconnect`. Other
 * surfaces keep the connection alive and consume the owner's shared counts.
 */
export function usePersonalEvents(
  onEvent: (event: UserSseEvent) => void,
  onReconnect?: () => void,
  enabled = true,
): void {
  const accountId = useAuth().user?.id;
  const eventRef = useRef(onEvent);
  const reconnectRef = useRef(onReconnect);
  useEffect(() => {
    eventRef.current = onEvent;
  }, [onEvent]);
  useEffect(() => {
    reconnectRef.current = onReconnect;
  }, [onReconnect]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    // A local comment edit can update the board and the personal stream
    // together. The same row might also be in the first REST snapshot.
    // Reconcile one burst against the active page (or the bell when closed).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      clearTimeout(timer);
      timer = undefined;
      if (localTransport && !localTransport.streamsReady()) return;
      reconnectRef.current?.();
    };
    const invalidate = () => {
      if (timer === undefined && reconnectRef.current) {
        timer = setTimeout(refresh, 50);
      }
    };
    const offRefresh = localTransport ? onInboxRefresh(invalidate) : undefined;
    void import("@/store/personal-events")
      .then(({ subscribePersonalEvents }) => {
        if (cancelled) return;
        unsubscribe = subscribePersonalEvents(
          localTransport ? invalidate : (event) => eventRef.current(event),
          refresh,
          accountId,
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      offRefresh?.();
      unsubscribe?.();
    };
  }, [enabled, accountId]);
}
