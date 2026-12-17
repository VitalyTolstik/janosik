import { describe, expect, it } from "vitest";

import {
  ApiError,
  describeError,
  errorStructuredContent,
  isRateLimited,
  isTransientNetworkError,
  parseRetryAfter,
  rateLimitDelayMs,
} from "./errors.js";

describe("describeError", () => {
  it.each([
    [403, "feature_disabled", "account", "feature is disabled"],
    [409, "limit_exceeded", "board", "Free capacity"],
    [413, "payload_too_large", "comment", "Shorten the comment"],
  ] as const)(
    "keeps %i quota details separate from transport throttling",
    (status, code, scope, action) => {
      const quota = { version: 1, metric: "usage", scope, unit: "count" };
      const error = new ApiError(status, { code, details: { quota } });
      expect(errorStructuredContent(error)).toMatchObject({
        ok: false,
        status,
        code,
        retryable: false,
        details: { quota },
      });
      expect(describeError(error)).toContain(action);
      expect(isRateLimited(error)).toBe(false);
    },
  );

  it.each([
    ["keys", "revoke an unused key"],
    ["sessions", "janosik_end_session"],
    ["claims", "janosik_release_card"],
    ["runs", "Wait for the active run to finish"],
  ])("describes how to recover from the %s quota", (metric, hint) => {
    const quota = {
      version: 1,
      metric,
      scope: "account",
      unit: "count",
      limit: 2,
      used: 2,
    };
    const error = new ApiError(409, {
      code: "limit_exceeded",
      details: { quota },
    });
    expect(describeError(error)).toContain(hint);
    expect(errorStructuredContent(error)).toMatchObject({
      code: "limit_exceeded",
      details: { quota },
    });
    expect(isRateLimited(error)).toBe(false);
  });

  it("keeps redacted account windows without a fabricated wait", () => {
    const quota = {
      version: 1,
      metric: "newBoards",
      scope: "account",
      unit: "boards/owner/24h",
      requested: 1,
    };
    const error = new ApiError(429, {
      code: "free_write_rate",
      details: { quota },
    });
    expect(describeError(error)).toContain("Wait for the limit to reset");
    expect(errorStructuredContent(error)).not.toHaveProperty("retryAfter");
    expect(errorStructuredContent(error)).toMatchObject({
      code: "free_write_rate",
      details: { quota },
    });
    expect(isRateLimited(error)).toBe(false);
  });

  it("requires fresh approval when an oversized batch is changed", () => {
    const quota = {
      version: 1,
      metric: "bulk",
      scope: "board",
      unit: "commands/batch",
      limit: 10,
      requested: 11,
    };
    const error = new ApiError(413, {
      code: "free_batch_size",
      details: { quota },
    });
    expect(describeError(error)).toContain("obtain fresh approval");
    expect(isRateLimited(error)).toBe(false);
  });

  it("preserves write-policy refusals for tool clients", () => {
    const body = {
      code: "probe_declined",
      retryable: false,
      message: "The write policy declined this operation.",
    };
    const error = new ApiError(409, body);
    expect(errorStructuredContent(error)).toMatchObject({
      ok: false,
      status: 409,
      ...body,
    });
    expect(describeError(error)).toContain(body.code);
    expect(isRateLimited(error)).toBe(false);
  });

  it("asks the agent to shorten a comment rejected by the write policy", () => {
    const body = {
      code: "free_comment_size",
      retryable: false,
      message: "The write policy declined this operation.",
    };
    const error = new ApiError(413, body);
    expect(errorStructuredContent(error)).toMatchObject({
      ok: false,
      status: 413,
      ...body,
    });
    const message = describeError(error);
    expect(message).toContain("Shorten the comment");
    expect(message).not.toMatch(/attachment|byte|file/i);
    expect(isRateLimited(error)).toBe(false);
  });

  it("keeps the byte limit for oversized payloads unrelated to comments", () => {
    expect(describeError(new ApiError(413, { limit: 512 }))).toContain(
      "512-byte limit",
    );
  });

  it("points at the field of a 400 validation error", () => {
    const message = describeError(
      new ApiError(400, {
        field: "action.title",
        message: "must not be blank",
      }),
    );
    expect(message).toContain("action.title");
    expect(message).toContain("must not be blank");
  });

  it("explains a 401 as a token problem", () => {
    expect(describeError(new ApiError(401, {}))).toMatch(/API token/i);
  });

  it("explains a 403 as a role problem", () => {
    expect(describeError(new ApiError(403, {}))).toMatch(/permission/i);
  });

  it("explains how to replace an expired session", () => {
    const error = new ApiError(403, { code: "agent_session_expired" });
    expect(describeError(error)).toContain("janosik_start_session");
    expect(isRateLimited(error)).toBe(false);
  });

  it("explains scope_denied with the required preset and no blind retry", () => {
    const message = describeError(
      new ApiError(403, {
        code: "scope_denied",
        action: "DELETE_CARD",
        requiredScope: "worker",
        effectiveTokenScope: "observer",
      }),
    );
    expect(message).toContain("DELETE_CARD");
    expect(message).toContain("worker");
    expect(message).toContain("Do not retry");
  });

  it("explains a board-scoped token refused on another board", () => {
    const message = describeError(
      new ApiError(403, {
        code: "scope_denied",
        reason: "board_scope",
      }),
    );
    expect(message).toMatch(/different board/i);
    expect(message).toMatch(/Do not/);
  });

  it("explains a board-role scope denial without blaming the preset", () => {
    const message = describeError(
      new ApiError(403, {
        code: "scope_denied",
        requiredRoles: ["ADMIN"],
      }),
    );
    expect(message).toMatch(/board role/i);
    expect(message).toContain("ADMIN");
    expect(message).toMatch(/Do not/);
  });

  it("explains destructive_denied as a board-policy stop", () => {
    const message = describeError(
      new ApiError(403, {
        code: "destructive_denied",
        action: "DELETE_CARD",
        reason: "board_policy",
      }),
    );
    expect(message).toMatch(/policy blocks destructive/i);
    expect(message).toMatch(/human/i);
  });

  it("explains pat_forbidden as a session-only route", () => {
    expect(describeError(new ApiError(403, { code: "pat_forbidden" }))).toMatch(
      /session-only/i,
    );
  });

  it("explains approval_required with the created request and next step", () => {
    const message = describeError(
      new ApiError(409, {
        code: "approval_required",
        action: "DELETE_CARD",
        approvalId: "apr_1",
        expiresAt: Date.now() + 60_000,
      }),
    );
    expect(message).toMatch(/approval required/i);
    expect(message).toContain("DELETE_CARD");
    expect(message).toContain("apr_1");
    expect(message).toMatch(/janosik_wait_for_decision/);
    expect(message).toMatch(/do not retry/i);
  });

  it("resubmits the same plan for a fresh approval after expiry", () => {
    const message = describeError(
      new ApiError(409, { code: "approval_expired" }),
    );
    expect(message).toMatch(/expired/i);
    expect(message).toMatch(
      /fresh approval id.*same plan.*janosik_request_approval/i,
    );
  });

  it("explains the other approval refusals without a blind retry", () => {
    for (const [code, pattern] of [
      ["approval_expired", /expired/i],
      ["approval_mismatch", /planHash/i],
      ["approval_consumed", /already applied/i],
      ["approval_not_pending", /not pending|approved|rejected/i],
      ["approval_rejected", /rejected/i],
      ["approval_cancelled", /cancelled/i],
    ] as const) {
      const message = describeError(new ApiError(409, { code }));
      expect(message).toMatch(pattern);
      expect(message).toMatch(/do not retry|request a (new|fresh)|re-read/i);
    }
  });

  it("explains a wip conflict with the next step", () => {
    const message = describeError(new ApiError(409, { conflict: "wip" }));
    expect(message).toMatch(/limit/i);
    expect(message).toMatch(/retry/i);
  });

  it("reports the current version on a version conflict", () => {
    const message = describeError(
      new ApiError(409, {
        conflict: "version",
        currentVersion: 42,
        versions: { "card:c1": 7 },
      }),
    );
    expect(message).toContain("42");
    expect(message).toContain("card:c1=7");
    expect(message).toMatch(/targeted/i);
  });

  it("explains a workflow conflict without inviting a blind retry", () => {
    const message = describeError(
      new ApiError(409, {
        conflict: "workflow",
        currentVersion: 5,
        workflow: {
          code: "transition_not_allowed",
          fromColumnId: "backlog",
          toColumnId: "done",
          allowedToColumnIds: ["doing"],
        },
      }),
    );
    expect(message).toContain("doing");
    expect(message).toContain("Do not retry");
  });

  it("names the failed workflow conditions on a condition conflict", () => {
    const message = describeError(
      new ApiError(409, {
        conflict: "workflow",
        workflow: {
          code: "condition_failed",
          fromColumnId: "review",
          toColumnId: "done",
          allowedToColumnIds: [],
          failedConditions: ["requireChecklistsDone"],
        },
      }),
    );
    expect(message).toContain("requireChecklistsDone");
    expect(message).toContain("not a bug");
  });

  it("turns a fetch failure into a reachability hint", () => {
    expect(describeError(new TypeError("fetch failed"))).toMatch(
      /could not reach/i,
    );
  });

  it("falls back to the message for a plain error", () => {
    expect(describeError(new Error("boom"))).toBe("Error: boom");
  });

  it("surfaces a REST error body's message on 404", () => {
    const message = describeError(
      new ApiError(404, {
        message: "No user with that email",
        statusCode: 404,
      }),
    );
    expect(message).toContain("No user with that email");
  });

  it("surfaces a REST error body's message on 409 without a conflict key", () => {
    const message = describeError(
      new ApiError(409, { message: "User already has a pending invitation" }),
    );
    expect(message).toContain("pending invitation");
  });

  it("shows the envelope code, retryable flag and requestId", () => {
    const message = describeError(
      new ApiError(429, {
        code: "rate_limited",
        message: "slow down",
        retryable: true,
        requestId: "req-42",
        retryAfter: 2,
      }),
    );
    expect(message).toContain("code: rate_limited");
    expect(message).toContain("retryable: true");
    expect(message).toContain("requestId: req-42");
    expect(message).toContain("2s");
  });

  it("explains an idempotency conflict without inviting a blind retry", () => {
    const message = describeError(
      new ApiError(409, {
        code: "idempotency_conflict",
        retryable: false,
        requestId: "req-43",
      }),
    );
    expect(message).toMatch(/Idempotency-Key/i);
    expect(message).toMatch(/fresh key/i);
  });

  it("adds approval id and expiry guidance when present", () => {
    const message = describeError(
      new ApiError(409, {
        code: "approval_required",
        approvalId: "apr-1",
        expiresAt: Date.UTC(2026, 10, 10, 12, 0, 0),
        retryable: false,
      }),
    );
    expect(message).toContain("apr-1");
    expect(message).toMatch(/janosik_wait_for_decision/i);
  });
});

describe("rate-limit retry policy (TASK-200.3)", () => {
  it("parses delta-seconds and HTTP-date Retry-After values", () => {
    expect(parseRetryAfter("2")).toBe(2);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
    const at = new Date(Date.now() + 5_000).toUTCString();
    const parsed = parseRetryAfter(at);
    expect(parsed).toBeGreaterThanOrEqual(3);
    expect(parsed).toBeLessThanOrEqual(5);
  });

  it("adds jitter on top of Retry-After instead of masking it", () => {
    const error = new ApiError(429, { code: "rate_limited" }, 2);
    const delay = rateLimitDelayMs(error, 1, () => 0);
    expect(delay).toBeGreaterThan(2_000);
    expect(delay).toBeLessThanOrEqual(8_000);
    expect(delay).toBe(2_050);
  });

  it("falls back to capped, jittered exponential backoff", () => {
    const error = new ApiError(429, { code: "rate_limited" });
    expect(rateLimitDelayMs(error, 1, () => 0)).toBe(50);
    expect(rateLimitDelayMs(error, 2, () => 0)).toBe(100);
    expect(rateLimitDelayMs(error, 3, () => 1)).toBe(600);
  });

  it("waits at least Retry-After up to 8 s and jitters the headroom", () => {
    const sevenAndHalf = new ApiError(429, { code: "rate_limited" }, 7.5);
    expect(rateLimitDelayMs(sevenAndHalf, 1, () => 0)).toBe(7_550);
    expect(rateLimitDelayMs(sevenAndHalf, 1, () => 0.5)).toBe(7_800);
    const high = rateLimitDelayMs(sevenAndHalf, 1, () => 1);
    expect(high).toBeGreaterThanOrEqual(7_500);
    expect(high).toBeLessThanOrEqual(8_000);
  });

  it("jitters exactly 8 s instead of returning a fixed cap", () => {
    const eight = new ApiError(429, { code: "rate_limited" }, 8);
    expect(rateLimitDelayMs(eight, 1, () => 0)).toBe(7_400);
    expect(rateLimitDelayMs(eight, 1, () => 0.5)).toBe(7_700);
    const high = rateLimitDelayMs(eight, 1, () => 1);
    expect(high).toBe(8_000);
    expect(high).toBeLessThanOrEqual(8_000);
  });

  it("keeps jitter when Retry-After is above the cap", () => {
    const tenSeconds = new ApiError(429, { code: "rate_limited" }, 10);
    const low = rateLimitDelayMs(tenSeconds, 1, () => 0);
    const high = rateLimitDelayMs(tenSeconds, 1, () => 0.999);
    expect(low).toBe(7_400);
    expect(high).toBeGreaterThan(low);
    expect(high).toBeLessThanOrEqual(8_000);
    expect(low).not.toBe(8_000);
    expect(high).not.toBe(8_000);
    // A fixed random inside the band is deterministic and still bounded.
    expect(rateLimitDelayMs(tenSeconds, 1, () => 0.5)).toBe(7_700);
    expect(
      rateLimitDelayMs(new ApiError(429, { code: "rate_limited" }, 600), 1), //
    ).toBeLessThanOrEqual(8_000);
  });

  it("treats the queued 503 as rate limiting, not a generic outage", () => {
    expect(isRateLimited(new ApiError(429, { code: "rate_limited" }))).toBe(
      true,
    );
    expect(isRateLimited(new ApiError(503, { code: "rate_limited" }))).toBe(
      true,
    );
    expect(
      isRateLimited(new ApiError(503, { code: "board_write_timeout" })),
    ).toBe(false);
    expect(
      isRateLimited(
        new ApiError(503, {
          code: "ready_poll_capacity",
          retryable: true,
          retryAfter: 5,
        }),
      ),
    ).toBe(true);
    expect(isRateLimited(new Error("fetch failed"))).toBe(false);
  });

  it("treats board-read backpressure as transient", () => {
    expect(
      isTransientNetworkError(
        new ApiError(503, {
          code: "board_read_busy",
          retryable: true,
          retryAfter: 2,
        }),
      ),
    ).toBe(true);
    expect(
      isTransientNetworkError(
        new ApiError(503, { code: "board_read_timeout", retryable: true }),
      ),
    ).toBe(true);
    expect(
      isTransientNetworkError(
        new ApiError(503, { code: "board_write_timeout" }),
      ),
    ).toBe(true);
  });

  it("explains the exhausted automatic retry without inviting a spin", () => {
    const message = describeError(
      new ApiError(429, { code: "rate_limited", retryAfter: 2 }),
    );
    expect(message).toMatch(/retried automatically/i);
    expect(message).toMatch(/2s/);
    expect(message).toMatch(/reduce the cadence/i);

    const queued = describeError(
      new ApiError(503, { code: "rate_limited", retryAfter: 3 }),
    );
    expect(queued).toMatch(/retried automatically/i);
    expect(queued).toMatch(/3s/);
    expect(queued).not.toMatch(/instance is unavailable/i);
  });
});

describe("errorStructuredContent", () => {
  it("copies the server envelope and marks the result as not ok", () => {
    expect(
      errorStructuredContent(
        new ApiError(409, {
          code: "version_conflict",
          message: "stale",
          retryable: false,
          requestId: "req-9",
          currentVersion: 12,
        }),
      ),
    ).toMatchObject({
      ok: false,
      status: 409,
      code: "version_conflict",
      retryable: false,
      requestId: "req-9",
      currentVersion: 12,
    });
  });

  it("gives a network failure a retryable code", () => {
    expect(errorStructuredContent(new TypeError("fetch failed"))).toMatchObject(
      {
        ok: false,
        retryable: true,
        code: "network_error",
      },
    );
  });
});
