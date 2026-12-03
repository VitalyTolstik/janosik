import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  EMPTY_RUN_FILTER,
  type RunBoardScope,
} from "@/components/agents/run-model";

const hoisted = vi.hoisted(() => ({
  listRuns: vi.fn(),
}));

vi.mock("@/api/client", () => ({
  isApiEnabled: () => true,
  api: { listRuns: hoisted.listRuns },
}));

vi.mock("@/store/board-live", () => ({
  useBoardLive: () => ({
    agentControl: { subscribeRun: () => () => {} },
  }),
}));

import {
  RUN_REQUEST_TIMEOUT_MS,
  useAgentRuns,
} from "@/components/agents/use-agent-runs";

const BOARDS: RunBoardScope[] = [
  { id: "board-1", title: "Launch", role: "ADMIN" },
];

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useAgentRuns request timeout", () => {
  it("leaves the skeleton for the stale error state when /runs never resolves", async () => {
    vi.useFakeTimers();
    hoisted.listRuns.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() =>
      useAgentRuns(BOARDS, { enabled: true, filter: EMPTY_RUN_FILTER }),
    );

    expect(result.current.loading).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_REQUEST_TIMEOUT_MS);
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBe(true);
    expect(result.current.rows).toEqual([]);
    expect(result.current.errorBoardIds).toEqual(["board-1"]);
    expect(result.current.revokedBoardIds).toEqual([]);
    expect(result.current.lastLoadedAt).toBeNull();

    // The retry path starts a fresh, bounded request.
    await act(async () => {
      result.current.reload();
      await Promise.resolve();
    });
    expect(hoisted.listRuns).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_REQUEST_TIMEOUT_MS);
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBe(true);
  });

  it("renders an actually empty result as a fresh empty state, not a timeout", async () => {
    hoisted.listRuns.mockResolvedValue([]);
    const { result } = renderHook(() =>
      useAgentRuns(BOARDS, { enabled: true, filter: EMPTY_RUN_FILTER }),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.rows).toEqual([]);
    expect(result.current.error).toBe(false);
    expect(result.current.revokedBoardIds).toEqual([]);
    expect(result.current.lastLoadedAt).not.toBeNull();
  });

  it.each([
    [304, false],
    [401, false],
    [403, true],
  ])(
    "maps a %i response to the existing error/revoked state",
    async (status, revoked) => {
      hoisted.listRuns.mockRejectedValue({ status });
      const { result } = renderHook(() =>
        useAgentRuns(BOARDS, { enabled: true, filter: EMPTY_RUN_FILTER }),
      );

      await waitFor(() => expect(result.current.loading).toBe(false));
      // A revoked board is not "stale": its rows are gone by access, not age.
      expect(result.current.error).toBe(!revoked);
      expect(result.current.revokedBoardIds).toEqual(
        revoked ? ["board-1"] : [],
      );
      expect(result.current.errorBoardIds).toEqual(revoked ? [] : ["board-1"]);
    },
  );
});
