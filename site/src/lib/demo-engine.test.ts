import { describe, expect, it } from "vitest";

import {
  addDemoCard,
  applyBulkMove,
  checkMoveAllowed,
  createInitialDemoState,
  decideApproval,
  getEpicProgress,
  matchesCardFilter,
  moveCard,
  redoDemo,
  revertAgentRun,
  runNextAgentStep,
  scheduleCardDay,
  toggleAgentsPaused,
  toggleChecklistItem,
  undoDemo,
} from "./demo-engine";

describe("demo-engine", () => {
  it("initializes bilingual state with epics, keys, approvals, and sessions", () => {
    for (const lang of ["en", "ru"] as const) {
      const state = createInitialDemoState(lang);
      expect(state.columns).toHaveLength(4);
      expect(state.epics).toHaveLength(1);
      expect(state.cards["card_1"]?.issueKey).toBe("JC-001");
      expect(getEpicProgress(state, state.epics[0])).toEqual({
        done: 1,
        total: 4,
      });
    }
  });

  it("enforces workflow rules before WIP limits and supports undo/redo", () => {
    const state = createInitialDemoState("en");
    // Backlog -> Done jump is blocked by workflow.
    const jump = moveCard(state, "card_6", "col_done");
    expect(jump.ok).toBe(false);
    expect(jump.code).toBe("workflow");

    // Moving card_2 (has unchecked item chk_5) to Done is blocked by checklist gate.
    const incomplete = checkMoveAllowed(state, "card_2", "col_done");
    expect(incomplete.ok).toBe(false);
    expect(incomplete.code).toBe("workflow");

    // Completing chk_5 lets card_2 move to Done, and undo/redo restores cleanly.
    expect(toggleChecklistItem(state, "card_2", "chk_5").ok).toBe(true);
    const doneMove = moveCard(state, "card_2", "col_done");
    expect(doneMove.ok).toBe(true);
    expect(state.columns[3]?.cardIds).toContain("card_2");

    expect(undoDemo(state).ok).toBe(true);
    expect(state.columns[1]?.cardIds).toContain("card_2");
    expect(redoDemo(state).ok).toBe(true);
    expect(state.columns[3]?.cardIds).toContain("card_2");
  });

  it("enforces WIP limits when adding or moving cards", () => {
    const state = createInitialDemoState("en");
    // In Progress starts with 2/3 cards. Adding 1 works, 2nd hits WIP limit 3/3.
    expect(addDemoCard(state, "col_progress", "Third active card").ok).toBe(
      true,
    );
    const blocked = addDemoCard(state, "col_progress", "Fourth active card");
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("wip");
  });

  it("simulates agent steps, kill switch pause, approval consume, and run revert", () => {
    const state = createInitialDemoState("en");

    // Step 0: ticks chk_5 on card_2; Step 1: moves card_2 to Review and records run.
    expect(runNextAgentStep(state).ok).toBe(true);
    expect(runNextAgentStep(state).ok).toBe(true);
    expect(state.columns[2]?.cardIds).toContain("card_2");
    const batchRun = state.runs.find((r) => r.revertCardId === "card_2");
    expect(batchRun?.status).toBe("applied");

    // Pausing board agents blocks writes with agent_paused.
    toggleAgentsPaused(state);
    const pausedRes = runNextAgentStep(state);
    expect(pausedRes.ok).toBe(false);
    expect(pausedRes.code).toBe("agent_paused");

    // Resume and advance through claim (step 2) and destructive approval gate (step 3).
    toggleAgentsPaused(state);
    expect(runNextAgentStep(state).ok).toBe(true);
    const approvalGate = runNextAgentStep(state);
    expect(approvalGate.ok).toBe(false);
    expect(approvalGate.code).toBe("approval_required");

    // Approving apr_01 deletes JC-006.
    const pending = state.approvals.find((a) => a.status === "pending");
    expect(pending).toBeDefined();
    expect(decideApproval(state, pending!.id, "approved").ok).toBe(true);
    expect(state.cards["card_6"]).toBeUndefined();

    // Reverting the earlier move run returns card_2 to In Progress.
    expect(revertAgentRun(state, batchRun!.id).ok).toBe(true);
    expect(state.columns[1]?.cardIds).toContain("card_2");
  });

  it("supports scheduling, bulk move, and search filtering by key or comment", () => {
    const state = createInitialDemoState("en");
    expect(scheduleCardDay(state, "card_6", 20).ok).toBe(true);
    expect(state.cards["card_6"]?.dueDay).toBe(20);

    state.selectedCardIds = ["card_4"];
    expect(applyBulkMove(state, "col_progress").ok).toBe(true);
    expect(state.columns[1]?.cardIds).toContain("card_4");

    state.filter.query = "jc-001";
    expect(matchesCardFilter(state, state.cards["card_1"]!)).toBe(true);
    expect(matchesCardFilter(state, state.cards["card_2"]!)).toBe(false);

    state.filter.query = "20 MiB";
    expect(matchesCardFilter(state, state.cards["card_1"]!)).toBe(true);
  });
});
