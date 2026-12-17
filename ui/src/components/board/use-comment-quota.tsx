import { useId, useState } from "react";
import { ApiError } from "@/api/client";
import { useQuotaFeedback } from "@/components/ui/use-quota-feedback";

/** Show a local character count only after the server supplied a limit. */
export function useCommentQuota(draft: string, testId?: string) {
  const feedback = useQuotaFeedback();
  const counterId = useId();
  const [limit, setLimit] = useState<number>();
  // The API trims the submitted text and counts Unicode code points.
  const length = limit === undefined ? 0 : Array.from(draft.trim()).length;
  return {
    ...feedback,
    report(error: unknown, target?: HTMLElement | null) {
      if (!feedback.report(error, target)) return false;
      const quota = error instanceof ApiError ? error.quota : undefined;
      if (quota?.scope === "comment" && quota.unit === "characters/comment") {
        setLimit(quota.limit);
      }
      return true;
    },
    reset() {
      feedback.clear();
      setLimit(undefined);
    },
    describedBy:
      [feedback.describedBy, limit === undefined ? undefined : counterId]
        .filter(Boolean)
        .join(" ") || undefined,
    // The limit may change before the next explicit submit. The server also
    // accepts edits that shorten a previously oversized comment.
    counter:
      limit === undefined ? null : (
        <span
          id={counterId}
          aria-live="polite"
          data-testid={testId}
          className={
            length > limit
              ? "text-ui-meta tabular-nums text-danger"
              : "text-ui-meta tabular-nums text-muted-foreground"
          }
        >
          {length}/{limit}
        </span>
      ),
  };
}
