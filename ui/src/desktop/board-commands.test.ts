import { expect, it } from "vitest";
import { boardReducer, validateBoardAction, type Board } from "@janosik/shared";

import fixture from "../../../src-tauri/tests/fixtures/board-commands.json";
import { withCardIssueKeys } from "@/store/read-model";

it("matches the desktop command trace against the shared reducer after every write", () => {
  let board: Board = fixture.board;

  for (const [index, step] of fixture.steps.entries()) {
    const commandId = `command-${index + 1}`;
    const context = `${commandId} ${step.action.type}`;
    const checked = validateBoardAction({
      ...step.action,
      boardId: board.id,
      commandId,
    });
    if (!checked.ok)
      throw new Error(`${context} ${checked.field} ${checked.message}`);

    [board] = boardReducer([board], checked.action, { withActivity: false });
    expect(board.updatedAt, context).toBe(step.action.at);

    // Keys come from the writer's receipt. A copy must not inherit the original.
    for (const [id, key] of Object.entries(step.issueKeys ?? {})) {
      expect(board.cards[id].issueKey, context).toBeUndefined();
      board = withCardIssueKeys(board, { [id]: key });
      expect(board.cards[id].issueKey, context).toBe(key);
    }

    // The fixture uses JSON pointers. A null marks a field or row removed by
    // this command (absent in shared, absent or SQL NULL in the SQLite view).
    for (const [pointer, value] of Object.entries(step.expect)) {
      const path = pointer.slice(1).split("/");
      if (value === null) expect(board, context).not.toHaveProperty(path);
      else expect(board, context).toHaveProperty(path, value);
    }
  }
});
