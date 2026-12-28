import { useEffect } from "react";
import type { ApprovalStatus } from "@janosik/shared";

/** Refresh a queue when its earliest pending request reaches its deadline. */
export function useApprovalDeadline(
  rows: readonly { expiresAt: number; status: ApprovalStatus }[],
  now: number,
  setNow: (value: number) => void,
) {
  let next = Infinity;
  for (const row of rows) {
    if (row.status === "pending" && row.expiresAt > now)
      next = Math.min(next, row.expiresAt);
  }
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, next - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [next, setNow]);
}
