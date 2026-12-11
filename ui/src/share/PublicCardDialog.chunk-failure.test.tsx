import { describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";

import type { Board } from "@janosik/shared";
import { UserProfileProvider } from "@/components/board/UserProfileDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { BoardLiveProvider, createBoardLive } from "@/store/board-live";
import { PublicCardDialog } from "./PublicCardDialog";

/**
 * JC-128 review regression: a failing MDX chunk must not crash the anonymous
 * share route into the global error screen. The shared `ChunkBoundary` keeps
 * the card readable on the plain-text fallback (`commentPlainExcerpt`), and
 * that fallback shows labels/text — never raw `##`/`**`/attachment syntax.
 */
const chunk = vi.hoisted(() => ({
  reject: undefined as ((error: Error) => void) | undefined,
}));
vi.mock(
  "@/components/editor/DescriptionEditor",
  () =>
    new Promise<never>((_resolve, reject) => {
      chunk.reject = reject;
    }),
);

function board(description: string): Board {
  return {
    id: "b1",
    title: "Shared board",
    columns: [{ id: "c1", title: "Todo", cardIds: ["k1"], createdAt: 1 }],
    cards: {
      k1: {
        id: "k1",
        title: "Read me",
        labelIds: [],
        description,
        createdAt: 1,
        updatedAt: 1,
      },
    },
    labels: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

function renderDialog(cardBoard: Board) {
  const live = createBoardLive();
  live.members.set(cardBoard.id, []);
  return render(
    <I18nProvider>
      <TooltipProvider>
        <BoardLiveProvider live={live}>
          <UserProfileProvider boardId={cardBoard.id} publicView>
            <PublicCardDialog
              token="tok"
              board={cardBoard}
              members={[]}
              cardId="k1"
              includeComments={false}
              includeAttachments={false}
              onClose={() => {}}
            />
          </UserProfileProvider>
        </BoardLiveProvider>
      </TooltipProvider>
    </I18nProvider>,
  );
}

describe("PublicCardDialog markdown chunk failure", () => {
  it("keeps the card readable after the lazy import rejects", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    renderDialog(
      board(
        "## Plan\n\n**Ship** it, [the docs](https://example.test) and ![a screenshot](https://example.test/pic.png).",
      ),
    );

    await waitFor(() => expect(chunk.reject).toBeTypeOf("function"));
    const failure = new Error("MDX chunk could not load");
    await act(async () => chunk.reject?.(failure));
    await waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith(
        "Lazy chunk failed:",
        expect.objectContaining({
          cause: expect.objectContaining({ message: failure.message }),
        }),
        expect.any(String),
      ),
    );

    const description = screen.getByTestId("public-description");
    expect(description.textContent).toContain("Plan");
    expect(description.textContent).toContain("Ship it");
    expect(description.textContent).toContain("the docs");
    expect(description.textContent).toContain("a screenshot");
    // No raw markdown syntax leaks into the fallback.
    expect(description.textContent).not.toContain("#");
    expect(description.textContent).not.toContain("*");
    expect(description.textContent).not.toContain("](");
    // The rest of the dialog stays usable.
    expect(screen.getByRole("dialog")).toHaveTextContent("Read me");

    errorSpy.mockRestore();
  });
});
