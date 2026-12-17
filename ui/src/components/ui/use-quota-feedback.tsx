import { useId, useLayoutEffect, useRef, useState } from "react";
import { useQuotaMessage } from "@/extensions/use-quota-message";
import { QuotaRefusalMessage } from "@/extensions/QuotaRefusalMessage";

/** Keep a refusal next to the control that can retry it. */
export function useQuotaFeedback() {
  const quotaMessage = useQuotaMessage();
  const id = useId();
  const [message, setMessage] = useState<string>();
  const focusTarget = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const target = focusTarget.current;
    focusTarget.current = null;
    // A disabled submit button can drop focus while waiting. Restore it
    // only when the user has not already moved to another control.
    if (
      message &&
      target?.isConnected &&
      (document.activeElement === document.body ||
        document.activeElement?.matches(":disabled"))
    ) {
      target.focus();
    }
  }, [message]);

  return {
    report(error: unknown, target?: HTMLElement | null) {
      const text = quotaMessage(error);
      if (!text) return false;
      focusTarget.current = target ?? null;
      setMessage(text);
      return true;
    },
    clear: () => setMessage(undefined),
    describedBy: message ? id : undefined,
    alert: message ? <QuotaRefusalMessage id={id} message={message} /> : null,
  };
}
