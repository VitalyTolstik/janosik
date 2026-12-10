import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Board } from "@janosik/shared";
import { CardDialog } from "@/components/board/CardDialog";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import { BoardProvider } from "@/store/BoardContext";

vi.mock("@/components/editor/DescriptionEditor", () => {
  return import("react").then(({ forwardRef }) => ({
    // forwardRef: the card dialog passes a ref for paste-embedding.
    DescriptionEditor: forwardRef(function MockedDescriptionEditor(
      _props: Record<string, never>,
      _ref: unknown,
    ) {
      return <div data-testid="description-editor" />;
    }),
  }));
});

/**
 * The card dialog's copy-link affordance and the Activity section placement
 * (TASK-37): the key-row button copies the canonical card URL
 * (`/board/:id?card=<uuid>`), and the thread is the dialog's last section.
 */

const SAMPLE_BOARD: Board = {
  id: "b-1",
  title: "Link board",
  columns: [{ id: "col-1", title: "To do", cardIds: ["card-1"], createdAt: 1 }],
  cards: {
    "card-1": {
      id: "card-1",
      issueKey: "LB-001",
      title: "Careful card",
      labelIds: [],
      createdAt: 1,
      updatedAt: 1,
    },
  },
  labels: [],
  createdAt: 1,
  updatedAt: 1,
};

function tree(children: React.ReactNode) {
  return (
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <ToastProvider>
                <MemoryRouter initialEntries={["/board/b-1"]}>
                  <BoardProvider>{children}</BoardProvider>
                </MemoryRouter>
              </ToastProvider>
            </TooltipProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>
  );
}

const clipboardDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);
const execCommandDescriptor = Object.getOwnPropertyDescriptor(
  document,
  "execCommand",
);

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("janosik-boards", JSON.stringify([SAMPLE_BOARD]));
});

afterEach(() => {
  if (clipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  if (execCommandDescriptor) {
    Object.defineProperty(document, "execCommand", execCommandDescriptor);
  } else {
    Reflect.deleteProperty(document, "execCommand");
  }
});

describe("CardDialog copy link (TASK-37)", () => {
  it("copies the current deep link and confirms with a toast", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    render(tree(<CardDialog cardId="card-1" open onOpenChange={() => {}} />));

    fireEvent.click(screen.getByTestId("card-copy-link"));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/board/b-1?cardKey=LB-001`,
      ),
    );
    expect(await screen.findByText("Card link copied")).toBeInTheDocument();
  });

  it("shows the key above the title; the copy action lives on that row", () => {
    render(tree(<CardDialog cardId="card-1" open onOpenChange={() => {}} />));

    const keyRow = screen.getByTestId("card-issue-key-row");
    expect(screen.getByTestId("card-issue-key")).toHaveTextContent("LB-001");
    expect(keyRow).toContainElement(screen.getByTestId("card-copy-link"));
    // Touch tablets have no hover: the icon must stay visible and keep a
    // usable target instead of waiting for a hover that never arrives.
    const copyButton = screen.getByTestId("card-copy-link");
    expect(copyButton.parentElement?.className).toContain(
      "no-hover:opacity-100",
    );
    expect(copyButton.className).toContain("no-hover:h-11");
    expect(copyButton.className).toContain("no-hover:w-11");
    // The title row itself carries no copy affordance.
    expect(
      document.getElementById("card-title-input")?.closest(".card-title-row"),
    ).not.toContainElement(screen.getByTestId("card-copy-link"));
  });

  it("uses the textarea fallback when Clipboard API permission is denied", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi
          .fn()
          .mockRejectedValue(
            new Error("NotAllowedError: Write permission denied"),
          ),
      },
      configurable: true,
    });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });
    render(tree(<CardDialog cardId="card-1" open onOpenChange={() => {}} />));

    fireEvent.click(screen.getByTestId("card-copy-link"));

    expect(await screen.findByText("Card link copied")).toBeInTheDocument();
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(
      screen.queryByText("Could not copy the link"),
    ).not.toBeInTheDocument();
  });

  it("shows one error toast when both clipboard paths fail", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: vi.fn(() => false),
      configurable: true,
    });
    render(tree(<CardDialog cardId="card-1" open onOpenChange={() => {}} />));

    fireEvent.click(screen.getByTestId("card-copy-link"));

    expect(
      await screen.findByText("Could not copy the link"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Card link copied")).not.toBeInTheDocument();
  });

  it("switches between Comments and History with the segmented tabs", async () => {
    render(tree(<CardDialog cardId="card-1" open onOpenChange={() => {}} />));
    expect(
      screen.getByTestId("activity-toggle").closest("section"),
    ).toHaveAttribute("data-expanded", "true");

    const comments = screen.getByTestId("activity-tab-comments");
    expect(comments).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByTestId("activity-tab-history"));
    expect(screen.getByTestId("activity-tab-history")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(comments).toHaveAttribute("aria-pressed", "false");
    expect(await screen.findByTestId("history-list")).toBeInTheDocument();
    // The inactive view unmounts — the thread is re-read on return.
    expect(screen.queryByTestId("comment-input")).toBeNull();
  });
});
