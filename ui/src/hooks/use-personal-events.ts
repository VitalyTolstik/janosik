import { useEffect, useRef } from "react";
import type { UserSseEvent } from "@janosik/shared";

/**
 * Subscribe a surface to the shared personal inbox stream (INBOX-09).
 *
 * The connection module and the board SSE reader are loaded lazily, so a
 * signed-out boot or a build without a backend never pays for either. The
 * callbacks live in refs: a component re-render (a new row, a new tab) must
 * not tear down and re-open the one shared connection.
 */
export function usePersonalEvents(
  onEvent: (event: UserSseEvent) => void,
  onReconnect?: () => void,
  enabled = true,
): void {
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
    void import("@/store/personal-events")
      .then(({ subscribePersonalEvents }) => {
        if (cancelled) return;
        unsubscribe = subscribePersonalEvents(
          (event) => eventRef.current(event),
          () => reconnectRef.current?.(),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [enabled]);
}
