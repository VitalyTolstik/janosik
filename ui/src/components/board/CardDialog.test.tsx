import { useState } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthContext, AuthProvider, useAuth } from "@/auth/AuthContext";
import { BoardSection } from "@/components/BoardSection";
import { createSeedBoard, LIMITS, type AttachmentDto } from "@janosik/shared";
import type { Board } from "@janosik/shared";
import { CardDialog } from "@/components/board/CardDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/hooks/use-theme";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { I18nProvider } from "@/i18n";
import { BoardProvider, useBoard } from "@/store/BoardContext";
import { ToastProvider } from "@/components/Toast";
import { api, ApiError } from "@/api/client";
import { SlotsContext, prepareSlots } from "@/extensions/slots";
import { FakeServer } from "@/test/fake-server";

/**
 * Integration test for the card description editor (MDXEditor): opening a
 * card shows the WYSIWYG editor seeded with the stored markdown; edits are
 * streamed into the board state (and survive a dialog reopen).
 *
 * The real MDXEditor (Lexical) is stubbed — it needs a full browser layout
 * engine; the editor itself is covered by the library's own test suite.
 */

const { inserted } = vi.hoisted(() => ({
  inserted: { markdown: [] as string[] },
}));

vi.mock("@/components/editor/DescriptionEditor", () => {
  return import("react").then(({ forwardRef, useImperativeHandle }) => ({
    // The real editor is stubbed — it needs a full browser layout engine.
    // The imperative surface (paste embedding) is part of the contract.
    DescriptionEditor: forwardRef(function MockedDescriptionEditor(
      {
        value,
        onChange,
      }: {
        value: string;
        onChange: (markdown: string) => void;
      },
      ref: React.Ref<{ insertMarkdown: (markdown: string) => void }>,
    ) {
      useImperativeHandle(ref, () => ({
        insertMarkdown: (markdown: string) => {
          inserted.markdown.push(markdown);
        },
      }));
      // Uncontrolled on purpose: the real MDXEditor reads `value` once and
      // owns its state, staging edits until the blur-commit lands.
      return (
        <textarea
          aria-label="Description"
          data-testid="description-editor"
          defaultValue={value}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    }),
  }));
});

vi.mock("@/components/editor/CommentEditor", () => ({
  CommentComposerEditor: ({
    value,
    onChange,
  }: {
    value: string;
    onChange: (markdown: string) => void;
  }) => (
    <textarea
      data-testid="comment-input"
      defaultValue={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
  CommentBody: ({ text }: { text: string }) => <p>{text}</p>,
}));

function renderBoard(entry = "/", slots = prepareSlots({})) {
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={[entry]}>
                <ToastProvider>
                  <AuthProvider>
                    <BoardProvider>
                      <BoardSection />
                    </BoardProvider>
                  </AuthProvider>
                </ToastProvider>
              </MemoryRouter>
            </TooltipProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
    {
      wrapper: ({ children }) => (
        <SlotsContext.Provider value={slots}>{children}</SlotsContext.Provider>
      ),
    },
  );
}

function RestoreSwitchHarness() {
  const [cardId, setCardId] = useState("card-1");
  const [otherUser, setOtherUser] = useState(false);
  const auth = useAuth();
  const user =
    otherUser && auth.user
      ? { ...auth.user, id: "second-principal" }
      : auth.user;
  const { updateCard } = useBoard();
  return (
    <>
      <button type="button" onClick={() => setCardId("card-2")}>
        Switch card
      </button>
      <button
        type="button"
        onClick={() => updateCard("card-1", { description: "Remote text" })}
      >
        Remote edit
      </button>
      <button
        type="button"
        onClick={() => setOtherUser((wasOther) => !wasOther)}
      >
        Switch principal
      </button>
      <AuthContext.Provider value={{ ...auth, user }}>
        <CardDialog cardId={cardId} open onOpenChange={() => {}} />
      </AuthContext.Provider>
    </>
  );
}

function renderRestoreSwitchHarness(slots = prepareSlots({})) {
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/board/board-main"]}>
                <ToastProvider>
                  <AuthProvider>
                    <BoardProvider>
                      <RestoreSwitchHarness />
                    </BoardProvider>
                  </AuthProvider>
                </ToastProvider>
              </MemoryRouter>
            </TooltipProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
    {
      wrapper: ({ children }) => (
        <SlotsContext.Provider value={slots}>{children}</SlotsContext.Provider>
      ),
    },
  );
}

function detachedAttachment(
  overrides: Partial<AttachmentDto> = {},
): AttachmentDto {
  return {
    id: "att-restore",
    cardId: "card-1",
    fileName: "spec.pdf",
    mimeType: "application/pdf",
    sizeBytes: 4,
    uploadedById: "user-1",
    transcodeStatus: "none",
    hasThumbnail: false,
    hasPoster: false,
    createdAt: 0,
    ...overrides,
  };
}

describe("CardDialog comment drafts", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
    const server = new FakeServer([
      {
        id: "b-1",
        title: "Board",
        columns: [
          {
            id: "col-1",
            title: "To do",
            cardIds: ["draft-a", "draft-b"],
            createdAt: 1,
          },
        ],
        cards: {
          "draft-a": {
            id: "draft-a",
            title: "Draft card A",
            labelIds: [],
            createdAt: 1,
            updatedAt: 1,
            links: [
              { id: "link-ab", type: "relates_to", targetCardId: "draft-b" },
            ],
          },
          "draft-b": {
            id: "draft-b",
            title: "Draft card B",
            labelIds: [],
            createdAt: 1,
            updatedAt: 1,
          },
        },
        labels: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    vi.stubGlobal("fetch", server.handle);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function enterDraft() {
    const input = await screen.findByTestId("comment-input");
    fireEvent.click(screen.getByTestId("comment-kind"));
    fireEvent.click(await screen.findByTestId("comment-kind-option-question"));
    await userEvent.type(input, "A question in progress");
  }

  it.each(["Escape", "Close"])(
    "restores text and kind after %s and discards both with Cancel",
    async (close) => {
      renderBoard("/board/b-1?card=draft-a");
      await enterDraft();

      if (close === "Escape") {
        await userEvent.keyboard("{Escape}");
      } else {
        await userEvent.click(screen.getByRole("button", { name: "Close" }));
      }
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      await userEvent.click(screen.getByText("Draft card A"));
      expect(await screen.findByTestId("comment-input")).toHaveValue(
        "A question in progress",
      );
      expect(screen.getByTestId("comment-kind")).toHaveTextContent("Question");
      expect(screen.getByLabelText("Title")).toHaveFocus();

      await userEvent.click(screen.getByTestId("comment-cancel"));
      expect(screen.getByTestId("comment-input")).toHaveValue("");
      expect(screen.getByTestId("comment-kind")).toHaveTextContent("Note");
      await userEvent.click(screen.getByRole("button", { name: "Close" }));
      await userEvent.click(screen.getByText("Draft card A"));
      expect(await screen.findByTestId("comment-input")).toHaveValue("");
      expect(screen.getByTestId("comment-kind")).toHaveTextContent("Note");
    },
  );

  it("reverts a blank title instead of storing an unlabeled card", async () => {
    renderBoard("/board/b-1?card=draft-a");
    const title = await screen.findByLabelText("Title");
    fireEvent.change(title, { target: { value: "" } });
    expect(title).toHaveValue("");
    fireEvent.blur(title);
    await waitFor(() => expect(title).toHaveValue("Draft card A"));

    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await userEvent.click(screen.getByText("Draft card A"));
    expect(await screen.findByLabelText("Title")).toHaveValue("Draft card A");
  });

  it("keeps a blank title draft while focused and explains the rule", async () => {
    renderBoard("/board/b-1?card=draft-a");
    const title = await screen.findByLabelText("Title");
    await userEvent.click(title);
    fireEvent.change(title, { target: { value: "" } });
    expect(title).toHaveFocus();
    expect(title).toHaveValue("");

    // The old 400 ms quiet-commit timer reverted the field under the user's
    // hands; a blank draft must stay put until blur/close (QA-14 review).
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(title).toHaveFocus();
    expect(title).toHaveValue("");
    expect(screen.getByTestId("card-title-blank-hint")).toHaveTextContent(
      "A card needs a title",
    );
    expect(screen.getByTestId("card-title-blank-hint")).toHaveAttribute(
      "id",
      "card-title-blank-hint",
    );
    expect(title.getAttribute("aria-describedby")).toContain(
      "card-title-blank-hint",
    );

    fireEvent.blur(title);
    await waitFor(() => expect(title).toHaveValue("Draft card A"));
    await waitFor(() =>
      expect(screen.queryByTestId("card-title-blank-hint")).toBeNull(),
    );
  });

  it("restores only the source card's draft when following a link and returning", async () => {
    renderBoard("/board/b-1?card=draft-a");
    await enterDraft();

    await userEvent.click(screen.getByTestId("card-link-open"));
    expect(screen.getByLabelText("Title")).toHaveValue("Draft card B");
    expect(await screen.findByTestId("comment-input")).toHaveValue("");
    expect(screen.getByTestId("comment-kind")).toHaveTextContent("Note");

    await userEvent.click(screen.getByTestId("card-link-open"));
    expect(screen.getByLabelText("Title")).toHaveValue("Draft card A");
    expect(await screen.findByTestId("comment-input")).toHaveValue(
      "A question in progress",
    );
    expect(screen.getByTestId("comment-kind")).toHaveTextContent("Question");
    await userEvent.click(screen.getByTestId("comment-cancel"));
  });
});

describe("CardDialog quota refusals", () => {
  const slots = prepareSlots({
    formatQuotaError: ({ metric, limit }) => `${metric} limit ${limit}`,
  });
  const entry = "/board/board-main?card=card-1";
  const quota = {
    version: 1,
    scope: "account",
    metric: "writes",
    unit: "changes/min",
    limit: 7,
  };
  let server: FakeServer;

  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
    server = new FakeServer([createSeedBoard()]);
    vi.stubGlobal("fetch", server.handle);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("holds the refused description until Keep mine, even after correcting and blurring", async () => {
    server.failNextCommand(429, { details: { quota } });
    const writes = () =>
      server.requests.filter((r) => r.path.endsWith("/commands"));
    renderBoard(entry, slots);
    const editor = await screen.findByTestId("description-editor");
    fireEvent.change(editor, { target: { value: "Keep my draft" } });
    fireEvent.blur(editor);
    expect(await screen.findByText("writes limit 7")).toBeInTheDocument();
    const held = screen.getByTestId("description-editor");
    expect(held).toHaveValue("Keep my draft");
    fireEvent.change(held, { target: { value: "Edited draft" } });
    fireEvent.blur(held);
    fireEvent(window, new Event("pagehide"));
    expect(writes()).toHaveLength(1);
    fireEvent.click(screen.getByTestId("card-description-conflict-keep"));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]?.body).toMatchObject({
      action: { description: "Edited draft" },
    });
  });

  it("preserves both refused fields for their author only when one write is coalesced", async () => {
    server.failNextCommand(429, { details: { quota } });
    const writes = () =>
      server.requests.filter((r) => r.path.endsWith("/commands"));
    renderRestoreSwitchHarness(slots);
    const editor = await screen.findByTestId("description-editor");
    const title = screen.getByLabelText("Title");
    await waitFor(() => expect(title).not.toHaveValue(""));
    const savedTitle = (title as HTMLTextAreaElement).value;
    const savedDescription = (editor as HTMLTextAreaElement).value;
    fireEvent.change(title, { target: { value: "Private title" } });
    fireEvent.blur(title);
    fireEvent.change(editor, { target: { value: "Private description" } });
    fireEvent.blur(editor);
    expect(await screen.findByTestId("card-title-conflict")).toHaveTextContent(
      "writes limit 7",
    );
    expect(
      await screen.findByTestId("card-description-conflict"),
    ).toHaveTextContent("writes limit 7");
    expect(writes()).toHaveLength(1);
    expect(title).toHaveValue("Private title");
    expect(editor).toHaveValue("Private description");
    fireEvent.change(title, { target: { value: "Revised title" } });
    fireEvent.blur(title);
    fireEvent.click(screen.getByText("Switch principal"));
    expect(await screen.findByLabelText("Title")).toHaveValue(savedTitle);
    expect(await screen.findByTestId("description-editor")).toHaveValue(
      savedDescription,
    );
    expect(screen.queryByText("writes limit 7")).toBeNull();
    fireEvent.click(screen.getByText("Switch principal"));
    expect(await screen.findByLabelText("Title")).toHaveValue("Revised title");
    expect(await screen.findByTestId("description-editor")).toHaveValue(
      "Private description",
    );
    expect(screen.getByTestId("card-title-conflict")).toHaveTextContent(
      "writes limit 7",
    );
    expect(screen.getByTestId("card-description-conflict")).toHaveTextContent(
      "writes limit 7",
    );
    expect(writes()).toHaveLength(1);
    fireEvent.click(screen.getByTestId("card-description-conflict-reload"));
    fireEvent.click(screen.getByTestId("card-title-conflict-keep"));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]?.body).toMatchObject({
      action: { title: "Revised title" },
    });
  });

  it("keeps the checklist input focused after a refusal and retries only on submit", async () => {
    renderBoard(entry, slots);
    fireEvent.click(await screen.findByText("Add checklist"));
    const input = await screen.findByPlaceholderText("Add an item…");
    await waitFor(() =>
      expect(
        server.boards.get("board-main")?.cards["card-1"].checklists,
      ).toHaveLength(1),
    );
    server.failNextCommand(409, {
      details: {
        quota: {
          ...quota,
          scope: "checklist",
          metric: "lists",
          dimension: "items",
        },
      },
    });
    input.focus();
    fireEvent.change(input, { target: { value: "Next item" } });
    fireEvent.submit(input.closest("form")!);
    const refusal = await screen.findByText("lists limit 7");
    expect(input).toHaveAttribute("aria-describedby", refusal.id);
    expect(input).toHaveFocus();
    expect(input).toHaveValue("Next item");
    fireEvent.change(input, { target: { value: "Revised item" } });
    expect(screen.queryByText("lists limit 7")).toBeNull();
    expect(
      server.requests.filter((r) => r.path.endsWith("/commands")),
    ).toHaveLength(2);
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(input).toHaveValue(""));
    expect(screen.getByText("Revised item")).toBeInTheDocument();
  });

  it("counts the submitted Unicode text against the last real comment limit", async () => {
    const create = vi.spyOn(api, "createComment").mockRejectedValueOnce(
      new ApiError(413, {
        details: {
          quota: {
            ...quota,
            metric: "commentText",
            scope: "comment",
            unit: "characters/comment",
            limit: 2,
          },
        },
      }),
    );
    renderBoard(entry, slots);
    const input = await screen.findByTestId("comment-input");
    fireEvent.change(input, { target: { value: "  👋ab  " } });
    fireEvent.click(screen.getByTestId("comment-send"));
    await screen.findByText("commentText limit 2");
    expect(input).toHaveValue("  👋ab  ");
    expect(screen.getByTestId("comment-counter")).toHaveTextContent("3/2");
    fireEvent.change(input, { target: { value: "👋a" } });
    expect(screen.getByTestId("comment-counter")).toHaveTextContent("2/2");
    expect(create).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("comment-send"));
    await waitFor(() =>
      expect(screen.getByTestId("comment-input")).toHaveValue(""),
    );
    expect(create).toHaveBeenCalledTimes(2);
  });

  it.each(["picker", "paste"])(
    "shows the server file limit on %s and preserves the description",
    async (source) => {
      const upload = vi.spyOn(api, "uploadAttachment").mockRejectedValue(
        new ApiError(413, {
          details: {
            quota: {
              ...quota,
              metric: "files",
              unit: "bytes/file",
              limit: 2048,
            },
          },
        }),
      );
      renderBoard(entry, slots);
      const editor = await screen.findByTestId("description-editor");
      fireEvent.change(editor, { target: { value: "Keep this draft" } });
      const file = new File(["bits"], "image.png", { type: "image/png" });
      if (source === "picker") {
        fireEvent.change(await screen.findByTestId("card-attachments-input"), {
          target: { files: [file] },
        });
      } else {
        fireEvent.paste(editor, { clipboardData: { files: [file, file] } });
      }
      expect(await screen.findByText("files limit 2048")).toHaveAttribute(
        "role",
        "alert",
      );
      expect(screen.queryByText(/25 MB/)).toBeNull();
      expect(editor).toHaveValue("Keep this draft");
      expect(upload).toHaveBeenCalledTimes(1);
    },
  );
});

describe("CardDialog read-model deep links (TASK-200.9)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    api.clearAccessToken();
    api.onAuthLost = null;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("opens a card outside the first summary page by fetching its detail", async () => {
    const cardIds = Array.from({ length: 60 }, (_, index) => `deep-${index}`);
    const server = new FakeServer([
      {
        id: "b-1",
        title: "Deep board",
        columns: [{ id: "col-1", title: "Todo", cardIds, createdAt: 1 }],
        cards: Object.fromEntries(
          cardIds.map((id, index) => [
            id,
            {
              id,
              title: `Deep card ${index}`,
              description: `deep body ${index}`,
              labelIds: [],
              createdAt: index,
              updatedAt: index,
            },
          ]),
        ),
        labels: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    vi.stubGlobal("fetch", server.handle);

    renderBoard("/board/b-1?card=deep-55");
    await waitFor(
      () => expect(screen.getByLabelText("Title")).toHaveValue("Deep card 55"),
      { timeout: 15_000 },
    );
    expect(
      (await screen.findByLabelText("Description")) as HTMLTextAreaElement,
    ).toHaveValue("deep body 55");
    expect(screen.queryByText("Card not found")).toBeNull();
  }, 20_000);

  function linkedDeepBoard(): Board {
    const cardIds = Array.from({ length: 60 }, (_, index) => `deep-${index}`);
    return {
      id: "b-1",
      title: "Deep board",
      columns: [{ id: "col-1", title: "Todo", cardIds, createdAt: 1 }],
      cards: Object.fromEntries(
        cardIds.map((id, index) => [
          id,
          {
            id,
            title: `Deep card ${index}`,
            description: `deep body ${index}`,
            labelIds: [],
            createdAt: index,
            updatedAt: index,
            ...(id === "deep-0"
              ? {
                  links: [
                    {
                      id: "l-deep",
                      type: "blocks" as const,
                      targetCardId: "deep-55",
                    },
                  ],
                }
              : {}),
          },
        ]),
      ),
      labels: [],
      createdAt: 1,
      updatedAt: 1,
    };
  }

  async function openLinkedDeepCard(server: FakeServer) {
    renderBoard("/board/b-1?card=deep-55");
    const title = await screen.findByLabelText(
      "Title",
      {},
      { timeout: 15_000 },
    );
    expect(title).toHaveValue("Deep card 55");
    await screen.findByLabelText("Description");
    await waitFor(() =>
      expect(
        server.requests.some(
          (entry) => entry.path === "/api/v1/boards/b-1/events",
        ),
      ).toBe(true),
    );
    return () =>
      server.requests.filter(
        (entry) =>
          entry.method === "GET" &&
          entry.path === "/api/v1/boards/b-1/cards/deep-55",
      ).length;
  }

  it("keeps an open detail card mounted when a foreign source is deleted", async () => {
    const server = new FakeServer([linkedDeepBoard()]);
    vi.stubGlobal("fetch", server.handle);
    const detailReads = await openLinkedDeepCard(server);
    const before = detailReads();

    act(() => {
      server.publishCommand("b-1", {
        type: "DELETE_CARD",
        cardId: "deep-0",
        at: Date.now(),
      });
    });

    await waitFor(() => expect(detailReads()).toBeGreaterThan(before), {
      timeout: 15_000,
    });
    // The body stayed mounted throughout; only its reverse rows refreshed.
    expect(screen.queryByTestId("card-detail-loading")).toBeNull();
    expect(screen.getByLabelText("Description")).toHaveValue("deep body 55");
  }, 25_000);

  it("keeps an open detail card mounted when a foreign source is archived", async () => {
    const server = new FakeServer([linkedDeepBoard()]);
    vi.stubGlobal("fetch", server.handle);
    const detailReads = await openLinkedDeepCard(server);
    const before = detailReads();

    act(() => {
      server.publishCommand("b-1", {
        type: "ARCHIVE_CARD",
        cardId: "deep-0",
        at: Date.now(),
      });
    });

    await waitFor(() => expect(detailReads()).toBeGreaterThan(before), {
      timeout: 15_000,
    });
    expect(screen.queryByTestId("card-detail-loading")).toBeNull();
    expect(screen.getByLabelText("Description")).toHaveValue("deep body 55");
  }, 25_000);
});

/** CardDialog with a control that swaps the open card without closing it. */
function CardSwitchHarness() {
  const [cardId, setCardId] = useState("card-1");
  return (
    <>
      <button type="button" onClick={() => setCardId("card-2")}>
        switch card
      </button>
      <CardDialog cardId={cardId} open onOpenChange={() => {}} />
    </>
  );
}

function renderCardSwitchHarness() {
  return render(
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <TooltipProvider>
              <MemoryRouter>
                <ToastProvider>
                  <BoardProvider>
                    <CardSwitchHarness />
                  </BoardProvider>
                </ToastProvider>
              </MemoryRouter>
            </TooltipProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>,
  );
}

async function openCardDialog(title: string) {
  renderBoard();
  fireEvent.click(screen.getByText(title));
  // Radix Dialog renders into a portal — find the dialog content.
  const dialog = await screen.findByRole("dialog");
  return dialog;
}

describe("CardDialog description editor", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("opens with the stored markdown and streams edits into the board", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");

    // The editor is seeded with the card's markdown. `DescriptionEditor` is
    // lazily imported, so wait for the Suspense boundary to resolve.
    const editor = (await within(dialog).findByLabelText(
      "Description",
    )) as HTMLTextAreaElement;
    expect(editor.value).toContain("**bold**");

    // An edit reaches the board state…
    fireEvent.change(editor, { target: { value: "Updated via MDXEditor" } });
    expect(editor.value).toBe("Updated via MDXEditor");

    // …and survives closing + reopening the dialog.
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(screen.getByText("Design the new onboarding flow"));
    const reopened = await screen.findByRole("dialog");
    const editorAgain = (await within(reopened).findByLabelText(
      "Description",
    )) as HTMLTextAreaElement;
    expect(editorAgain.value).toBe("Updated via MDXEditor");
  });

  it("commits the description once — on blur, not per keystroke", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");
    const editor = (await within(dialog).findByLabelText(
      "Description",
    )) as HTMLTextAreaElement;

    // Two edits with a pause between them stage locally…
    fireEvent.change(editor, { target: { value: "First part." } });
    fireEvent.change(editor, { target: { value: "First part. Second part." } });

    // …and leaving the editor is what lands a single update.
    fireEvent.blur(editor);
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(screen.getByText("Design the new onboarding flow"));
    const reopened = await screen.findByRole("dialog");
    const editorAgain = (await within(reopened).findByLabelText(
      "Description",
    )) as HTMLTextAreaElement;
    expect(editorAgain.value).toBe("First part. Second part.");
  });

  it("uploads a pasted image as a card attachment (Jira-style)", async () => {
    inserted.markdown.length = 0;
    const upload = vi.spyOn(api, "uploadAttachment").mockResolvedValue({
      id: "att-paste",
      cardId: "card-1",
      fileName: "pasted.png",
      mimeType: "image/png",
      sizeBytes: 4,
      uploadedById: "user-1",
      transcodeStatus: "none",
      hasThumbnail: false,
      hasPoster: false,
      createdAt: 0,
    });
    const dialog = await openCardDialog("Design the new onboarding flow");
    const editor = (await within(dialog).findByLabelText(
      "Description",
    )) as HTMLTextAreaElement;
    const before = editor.value;

    fireEvent.paste(editor, {
      clipboardData: {
        files: [new File(["bits"], "pasted.png", { type: "image/png" })],
      },
    });

    await waitFor(() => {
      expect(upload).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(File),
        {
          description: true,
        },
      );
    });
    // The image embeds into the description markdown at the cursor…
    await waitFor(() => {
      expect(inserted.markdown[0]).toBe(
        "\n\n![pasted.png](/api/v1/attachments/att-paste/content)\n\n",
      );
    });
    // …and the description text itself is untouched by an image paste.
    expect(editor.value).toBe(before);
  });

  it("embeds a pasted non-image file as a download link attachment", async () => {
    inserted.markdown.length = 0;
    const upload = vi.spyOn(api, "uploadAttachment").mockResolvedValue({
      id: "att-file",
      cardId: "card-1",
      fileName: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      uploadedById: "user-1",
      transcodeStatus: "none",
      hasThumbnail: false,
      hasPoster: false,
      createdAt: 0,
    });
    await openCardDialog("Design the new onboarding flow");
    const editor = await screen.findByLabelText("Description");

    fireEvent.paste(editor, {
      clipboardData: {
        files: [new File(["bits"], "spec.pdf", { type: "application/pdf" })],
      },
    });

    await waitFor(() => {
      expect(upload).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(File),
        {
          description: true,
        },
      );
      expect(inserted.markdown[0]).toBe(
        "\n\n[spec.pdf](/api/v1/attachments/att-file/content)\n\n",
      );
    });
  });

  it("restores a detached file by appending its markdown to the description (G-13)", async () => {
    // The section only exists in server mode; the fake server provides the
    // seed board the dialog reads while the attachment list stays stubbed.
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    const server = new FakeServer([createSeedBoard()]);
    vi.stubGlobal("fetch", server.handle);
    vi.spyOn(api, "listAttachments").mockResolvedValue([]);
    vi.spyOn(api, "listDetachedAttachments").mockResolvedValue([
      detachedAttachment(),
    ]);
    renderBoard("/board/board-main?card=card-1");
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByLabelText("Description");

    const group = await within(dialog).findByTestId(
      "card-detached-attachments",
    );
    fireEvent.click(group.querySelector("summary")!);
    fireEvent.click(within(dialog).getByTestId("card-attachment-restore"));

    await waitFor(() => {
      const value = (
        within(dialog).getByLabelText("Description") as HTMLTextAreaElement
      ).value;
      expect(value).toContain(
        "[spec.pdf](/api/v1/attachments/att-restore/content)",
      );
    });
    // The fake server received the real UPDATE_CARD save.
    const command = server.requests.find((request) => {
      if (!request.path.endsWith("/commands")) return false;
      const body = request.body as {
        action?: { type?: string; cardId?: string; description?: string };
      };
      return (
        body.action?.type === "UPDATE_CARD" &&
        body.action.cardId === "card-1" &&
        body.action.description?.includes(
          "/api/v1/attachments/att-restore/content",
        ) === true
      );
    });
    expect(command).toBeDefined();
    // Dropped from the detached bin, now a normal attachment row.
    expect(
      within(dialog).queryByTestId("card-detached-attachments"),
    ).not.toBeInTheDocument();
  });

  it("keeps the bin row and the description when the restore save fails", async () => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    const server = new FakeServer([createSeedBoard()]);
    vi.stubGlobal("fetch", server.handle);
    vi.spyOn(api, "listAttachments").mockResolvedValue([]);
    vi.spyOn(api, "listDetachedAttachments").mockResolvedValue([
      detachedAttachment(),
    ]);
    server.failNextCommand(400, { message: "save failed" });
    renderBoard("/board/board-main?card=card-1");
    const dialog = await screen.findByRole("dialog");
    const before = (await within(dialog).findByLabelText(
      "Description",
    )) as HTMLTextAreaElement;
    const group = await within(dialog).findByTestId(
      "card-detached-attachments",
    );
    fireEvent.click(group.querySelector("summary")!);
    fireEvent.click(within(dialog).getByTestId("card-attachment-restore"));

    expect(
      await screen.findByText("Could not restore the file to the description"),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByTestId("card-detached-attachments"),
    ).toBeInTheDocument();
    const editor = within(dialog).getByLabelText(
      "Description",
    ) as HTMLTextAreaElement;
    expect(editor.value).toBe(before.value);
    expect(editor.value).not.toContain("att-restore");
    // The generic sync toast is suppressed: only the restore copy appears.
    expect(
      screen.queryByText("The server rejected the change"),
    ).not.toBeInTheDocument();
  });

  it("restores onto the latest same-card description after a remote edit", async () => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    const server = new FakeServer([createSeedBoard()]);
    vi.stubGlobal("fetch", server.handle);
    let resolveFresh!: (items: AttachmentDto[]) => void;
    const fresh = new Promise<AttachmentDto[]>((resolve) => {
      resolveFresh = resolve;
    });
    vi.spyOn(api, "listAttachments").mockResolvedValue([]);
    vi.spyOn(api, "listDetachedAttachments")
      .mockResolvedValueOnce([detachedAttachment()])
      .mockReturnValueOnce(fresh)
      .mockResolvedValue([]);
    renderRestoreSwitchHarness();
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByLabelText("Description");
    const group = await within(dialog).findByTestId(
      "card-detached-attachments",
    );
    fireEvent.click(group.querySelector("summary")!);
    fireEvent.click(within(dialog).getByTestId("card-attachment-restore"));

    fireEvent.click(screen.getByText("Remote edit"));
    await waitFor(() =>
      expect(
        (within(dialog).getByLabelText("Description") as HTMLTextAreaElement)
          .value,
      ).toBe("Remote text"),
    );

    await act(async () => {
      resolveFresh([detachedAttachment()]);
    });

    await waitFor(() => {
      const value = (
        within(dialog).getByLabelText("Description") as HTMLTextAreaElement
      ).value;
      expect(value).toContain("Remote text");
      expect(value).toContain(
        "[spec.pdf](/api/v1/attachments/att-restore/content)",
      );
    });
    const updates = server.requests.filter((request) => {
      if (!request.path.endsWith("/commands")) return false;
      const body = request.body as {
        action?: { type?: string; description?: string };
      };
      return (
        body.action?.type === "UPDATE_CARD" &&
        body.action.description?.includes("att-restore") === true
      );
    });
    expect(updates).toHaveLength(1);
    const body = updates[0]!.body as { action: { description: string } };
    expect(body.action.description).toContain("Remote text");
  });

  it("refuses the restore when a same-card remote edit conflicts with a draft", async () => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    const server = new FakeServer([createSeedBoard()]);
    vi.stubGlobal("fetch", server.handle);
    let resolveFresh!: (items: AttachmentDto[]) => void;
    const fresh = new Promise<AttachmentDto[]>((resolve) => {
      resolveFresh = resolve;
    });
    vi.spyOn(api, "listAttachments").mockResolvedValue([]);
    vi.spyOn(api, "listDetachedAttachments")
      .mockResolvedValueOnce([detachedAttachment()])
      .mockReturnValueOnce(fresh)
      .mockResolvedValue([]);
    renderRestoreSwitchHarness();
    const dialog = await screen.findByRole("dialog");
    const editor = (await within(dialog).findByLabelText(
      "Description",
    )) as HTMLTextAreaElement;
    const group = await within(dialog).findByTestId(
      "card-detached-attachments",
    );
    fireEvent.click(group.querySelector("summary")!);
    fireEvent.click(within(dialog).getByTestId("card-attachment-restore"));
    fireEvent.change(editor, { target: { value: "Local draft" } });
    fireEvent.click(screen.getByText("Remote edit"));
    expect(
      await screen.findByText(/Someone else changed this description/),
    ).toBeInTheDocument();

    await act(async () => {
      resolveFresh([detachedAttachment()]);
    });

    expect(
      await screen.findByText(
        "Resolve the description conflict before restoring a file",
      ),
    ).toBeInTheDocument();
    const restoreUpdate = server.requests.find((request) => {
      if (!request.path.endsWith("/commands")) return false;
      const body = request.body as {
        action?: { type?: string; description?: string };
      };
      return (
        body.action?.type === "UPDATE_CARD" &&
        body.action.description?.includes("att-restore") === true
      );
    });
    expect(restoreUpdate).toBeUndefined();
    expect(
      (within(dialog).getByLabelText("Description") as HTMLTextAreaElement)
        .value,
    ).toBe("Local draft");
    // Resolve the conflict so the module-level held draft cannot leak into
    // the next test that reuses the seed board and card ids.
    fireEvent.click(within(dialog).getByRole("button", { name: "Reload" }));
  });

  it("enforces the real description limit guard", async () => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    const board = createSeedBoard();
    board.cards["card-1"]!.description = "x".repeat(LIMITS.description - 1);
    const server = new FakeServer([board]);
    vi.stubGlobal("fetch", server.handle);
    vi.spyOn(api, "listAttachments").mockResolvedValue([]);
    vi.spyOn(api, "listDetachedAttachments").mockResolvedValue([
      detachedAttachment(),
    ]);
    renderBoard("/board/board-main?card=card-1");
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByLabelText("Description");
    const group = await within(dialog).findByTestId(
      "card-detached-attachments",
    );
    fireEvent.click(group.querySelector("summary")!);
    fireEvent.click(within(dialog).getByTestId("card-attachment-restore"));

    expect(
      await screen.findByText(
        "The description would exceed its size limit — the file was not restored",
      ),
    ).toBeInTheDocument();
    const restoreUpdate = server.requests.find((request) => {
      if (!request.path.endsWith("/commands")) return false;
      const body = request.body as {
        action?: { type?: string; description?: string };
      };
      return (
        body.action?.type === "UPDATE_CARD" &&
        body.action.description?.includes("att-restore") === true
      );
    });
    expect(restoreUpdate).toBeUndefined();
  });

  it("keeps a staged draft after the restore save fails", async () => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    const server = new FakeServer([createSeedBoard()]);
    vi.stubGlobal("fetch", server.handle);
    vi.spyOn(api, "listAttachments").mockResolvedValue([]);
    vi.spyOn(api, "listDetachedAttachments").mockResolvedValue([
      detachedAttachment(),
    ]);
    server.failNextCommand(400, { message: "save failed" });
    renderBoard("/board/board-main?card=card-1");
    const dialog = await screen.findByRole("dialog");
    const editor = (await within(dialog).findByLabelText(
      "Description",
    )) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "My unsaved draft" } });
    const group = await within(dialog).findByTestId(
      "card-detached-attachments",
    );
    fireEvent.click(group.querySelector("summary")!);
    fireEvent.click(within(dialog).getByTestId("card-attachment-restore"));

    expect(
      await screen.findByText("Could not restore the file to the description"),
    ).toBeInTheDocument();
    await waitFor(() => {
      const current = (
        within(dialog).getByLabelText("Description") as HTMLTextAreaElement
      ).value;
      expect(current).toBe("My unsaved draft");
      expect(current).not.toContain("att-restore");
    });
  });

  it("saves a reference that exists only in the unsaved draft", async () => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    const server = new FakeServer([createSeedBoard()]);
    vi.stubGlobal("fetch", server.handle);
    vi.spyOn(api, "listAttachments").mockResolvedValue([]);
    vi.spyOn(api, "listDetachedAttachments").mockResolvedValue([
      detachedAttachment(),
    ]);
    renderBoard("/board/board-main?card=card-1");
    const dialog = await screen.findByRole("dialog");
    const editor = (await within(dialog).findByLabelText(
      "Description",
    )) as HTMLTextAreaElement;
    fireEvent.change(editor, {
      target: {
        value: "Draft\n\n[spec.pdf](/api/v1/attachments/att-restore/content)",
      },
    });
    const group = await within(dialog).findByTestId(
      "card-detached-attachments",
    );
    fireEvent.click(group.querySelector("summary")!);
    fireEvent.click(within(dialog).getByTestId("card-attachment-restore"));

    await waitFor(() => {
      const updates = server.requests.filter((request) => {
        if (!request.path.endsWith("/commands")) return false;
        const body = request.body as {
          action?: { type?: string; description?: string };
        };
        return (
          body.action?.type === "UPDATE_CARD" &&
          body.action.description?.includes("att-restore") === true
        );
      });
      expect(updates).toHaveLength(1);
      const body = updates[0]!.body as { action: { description: string } };
      expect(body.action.description).toContain("Draft");
      expect(body.action.description.match(/att-restore/g)).toHaveLength(1);
    });
  });

  it("does not duplicate a reference already present in the description", async () => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    const board = createSeedBoard();
    board.cards["card-1"]!.description =
      "![spec.pdf](/api/v1/attachments/att-restore/content)";
    const server = new FakeServer([board]);
    vi.stubGlobal("fetch", server.handle);
    vi.spyOn(api, "listAttachments").mockResolvedValue([]);
    vi.spyOn(api, "listDetachedAttachments").mockResolvedValue([
      detachedAttachment(),
    ]);
    renderBoard("/board/board-main?card=card-1");
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByLabelText("Description");
    const group = await within(dialog).findByTestId(
      "card-detached-attachments",
    );
    fireEvent.click(group.querySelector("summary")!);
    fireEvent.click(within(dialog).getByTestId("card-attachment-restore"));

    expect(
      await screen.findByText("This file is already in the description"),
    ).toBeInTheDocument();
    const updates = server.requests.filter((request) => {
      if (!request.path.endsWith("/commands")) return false;
      const body = request.body as { action?: { type?: string } };
      return body.action?.type === "UPDATE_CARD";
    });
    expect(updates).toEqual([]);
  });

  it("never applies a restore to the next card after a switch during the await", async () => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    const server = new FakeServer([createSeedBoard()]);
    vi.stubGlobal("fetch", server.handle);
    let resolveFresh!: (items: AttachmentDto[]) => void;
    const fresh = new Promise<AttachmentDto[]>((resolve) => {
      resolveFresh = resolve;
    });
    vi.spyOn(api, "listAttachments").mockResolvedValue([]);
    vi.spyOn(api, "listDetachedAttachments")
      .mockResolvedValueOnce([detachedAttachment()])
      .mockReturnValueOnce(fresh)
      .mockResolvedValue([]);
    renderRestoreSwitchHarness();
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByLabelText("Description");
    const group = await within(dialog).findByTestId(
      "card-detached-attachments",
    );
    fireEvent.click(group.querySelector("summary")!);
    fireEvent.click(within(dialog).getByTestId("card-attachment-restore"));

    fireEvent.click(screen.getByText("Switch card"));
    const editor = (await within(dialog).findByLabelText(
      "Description",
    )) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "New card draft" } });
    expect(editor.value).toBe("New card draft");

    await act(async () => {
      resolveFresh([detachedAttachment()]);
    });

    // The old card's callback never ran: the new draft is intact and no
    // UPDATE_CARD was sent for card-1.
    expect(editor.value).toBe("New card draft");
    const updates = server.requests.filter((request) => {
      if (!request.path.endsWith("/commands")) return false;
      const body = request.body as {
        action?: { type?: string; cardId?: string; description?: string };
      };
      return (
        body.action?.type === "UPDATE_CARD" &&
        body.action.description?.includes("att-restore") === true
      );
    });
    expect(updates).toEqual([]);
  });
});

describe("CardDialog collapsible sections (TASK-44)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("collapses and reopens the description without losing content", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");
    await within(dialog).findByLabelText("Description");

    const toggle = within(dialog).getByTestId("card-description-toggle");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(dialog).queryByLabelText("Description")).toBeNull();

    // Reopening remounts the lazy editor seeded from the board state.
    fireEvent.click(toggle);
    const editor = (await within(dialog).findByLabelText(
      "Description",
    )) as HTMLTextAreaElement;
    expect(editor.value).toContain("**bold**");
  });

  it("expands when a checklist is added from the collapsed header", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");

    const toggle = within(dialog).getByTestId("checklists-toggle");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    // The action stays reachable and reveals what it just created.
    fireEvent.click(within(dialog).getByText("Add checklist"));
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(dialog).getByText("Checklist")).toBeInTheDocument();
  });
});

describe("CardDialog input limits (TASK-20)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("shows the remaining-characters counter near the title limit", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");
    // No counter while the title is short.
    expect(within(dialog).queryByTestId("card-title-counter")).toBeNull();

    // Typing up to the last 60 chars reveals the live counter.
    const title = within(dialog).getByLabelText("Title");
    const longTitle = "T".repeat(299);
    fireEvent.change(title, { target: { value: longTitle } });
    const counter = within(dialog).getByTestId("card-title-counter");
    expect(counter).toHaveTextContent("1");
  });

  it("clamps an oversized description paste and raises a visible toast", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");
    const { LIMITS } = await import("@janosik/shared");

    const editor = within(dialog).getByLabelText(
      "Description",
    ) as HTMLTextAreaElement;
    fireEvent.change(editor, {
      target: { value: "D".repeat(LIMITS.description + 100) },
    });

    // The stored markdown is clamped to the limit… (re-query: the editor
    // remounts on overflow so its DOM resyncs with the clamped store)
    const clamped = within(dialog).getByLabelText(
      "Description",
    ) as HTMLTextAreaElement;
    expect(clamped.value).toHaveLength(LIMITS.description);
    // …and a beautiful error explains what happened.
    expect(
      await screen.findByText(
        new RegExp(
          `Too long — the limit is ${LIMITS.description} characters. The text was trimmed.`,
        ),
      ),
    ).toBeInTheDocument();
  });
});

describe("CardDialog due dates", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  /** Click a calendar day (by its day-of-month text) inside the popover.
      The calendar is lazy (TASK-19) — wait for the chunk to resolve. */
  async function pickDay(
    user: ReturnType<typeof userEvent.setup>,
    day: string,
  ) {
    // The calendar arrives in a lazy chunk (TASK-19); under full-suite load
    // its import can exceed the 1 s default waitFor timeout.
    await waitFor(
      () => {
        expect(
          [...document.querySelectorAll("button[data-day]")].some(
            (b) => b.textContent === day,
          ),
        ).toBe(true);
      },
      { timeout: 15_000 },
    );
    const target = [...document.querySelectorAll("button[data-day]")].find(
      (b) => b.textContent === day,
    );
    await user.click(target as HTMLElement);
  }

  it("sets a due date from the calendar and shows it on the card", async () => {
    const user = userEvent.setup();
    const dialog = await openCardDialog("Design the new onboarding flow");

    // The trigger starts as a placeholder…
    const trigger = within(dialog).getByTestId("due-date-trigger");
    expect(trigger).toHaveTextContent("Set due date");

    // …the popover with the calendar opens, picking a day applies it at once.
    await user.click(trigger);
    await pickDay(user, "15");

    // The badge on the card shows the deadline…
    await waitFor(() => {
      expect(screen.getAllByTestId("card-due-badge").length).toBeGreaterThan(0);
    });

    // …and the trigger shows the full date, with a remove action available
    // (the popover portals into <body>, outside the dialog element).
    expect(
      within(dialog).getByTestId("due-date-trigger"),
    ).not.toHaveTextContent("Set due date");
    expect(screen.getByTestId("due-date-remove")).toBeInTheDocument();
  });

  it("clears an existing due date", async () => {
    const user = userEvent.setup();
    const dialog = await openCardDialog("Design the new onboarding flow");

    await user.click(within(dialog).getByTestId("due-date-trigger"));
    await pickDay(user, "15");
    await waitFor(() => {
      expect(screen.getAllByTestId("card-due-badge").length).toBeGreaterThan(0);
    });

    await user.click(screen.getByTestId("due-date-remove"));
    expect(screen.queryByTestId("card-due-badge")).not.toBeInTheDocument();
    expect(within(dialog).getByTestId("due-date-trigger")).toHaveTextContent(
      "Set due date",
    );
  });
});

describe("CardDialog priority", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("sets a priority from the dropdown and shows the badge on the card", async () => {
    const user = userEvent.setup();
    const dialog = await openCardDialog("Design the new onboarding flow");

    // The trigger starts at the default…
    expect(within(dialog).getByTestId("priority-trigger")).toHaveTextContent(
      "Medium",
    );

    // …picking a level applies it at once…
    await user.click(within(dialog).getByTestId("priority-trigger"));
    await user.click(screen.getByTestId("priority-option-blocker"));

    // …and the card face shows the colored badge.
    await waitFor(() => {
      expect(
        screen.getAllByTestId("card-priority-badge").length,
      ).toBeGreaterThan(0);
    });
    expect(within(dialog).getByTestId("priority-trigger")).toHaveTextContent(
      "Blocker",
    );
  });
});

describe("CardDialog cover", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("applies a gradient cover and renders it on the card", async () => {
    const user = userEvent.setup();
    const dialog = await openCardDialog("Design the new onboarding flow");

    // The trigger starts as a placeholder…
    expect(within(dialog).getByTestId("cover-trigger")).toHaveTextContent(
      "Set cover",
    );

    // …picking a gradient applies it at once.
    await user.click(within(dialog).getByTestId("cover-trigger"));
    await user.click(await screen.findByRole("radio", { name: "Sunset" }));

    // The gradient cover band appears on the card behind the dialog…
    await waitFor(() => {
      expect(
        screen
          .getAllByTestId("card-cover")
          .some((el) => el.getAttribute("data-cover-type") === "gradient"),
      ).toBe(true);
    });

    // …and the trigger switches to the "change" state.
    expect(within(dialog).getByTestId("cover-trigger")).toHaveTextContent(
      "Change cover",
    );

    // Removing clears the cover.
    await user.click(screen.getByTestId("cover-remove"));
    await waitFor(() => {
      expect(screen.queryByTestId("card-cover")).not.toBeInTheDocument();
    });
    expect(within(dialog).getByTestId("cover-trigger")).toHaveTextContent(
      "Set cover",
    );
  });
});

describe("CardDialog duplicate", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("duplicates a card from the dialog: copy appears right below the original", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Card actions" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Duplicate card" }),
    );
    // Dialog closes and the copy renders on the board below the original.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const copies = screen.getAllByText(
      "Copy of Design the new onboarding flow",
    );
    expect(copies).toHaveLength(1);
    // The original is still there.
    expect(
      screen.getByText("Design the new onboarding flow"),
    ).toBeInTheDocument();
  });
});

describe("CardDialog checklists", () => {
  it("renames checklist and item with named inputs and keeps Escape inside the card", async () => {
    const user = userEvent.setup();
    const dialog = await openCardDialog("Design the new onboarding flow");
    await user.click(within(dialog).getByText("Add checklist"));
    const addItem = await within(dialog).findByPlaceholderText("Add an item…");
    await user.type(addItem, "Original item{Enter}");

    const toggleItem = await within(dialog).findByRole("button", {
      name: "Toggle Original item",
    });
    toggleItem.focus();
    await user.tab();
    expect(
      within(dialog).getByRole("button", {
        name: "Rename item: Original item",
      }),
    ).toHaveFocus();
    await user.keyboard("{Enter}");
    const item = within(dialog).getByRole("textbox", {
      name: "Checklist item name",
    });
    await user.clear(item);
    expect(item).toHaveAccessibleName("Checklist item name");
    await user.type(item, "Discarded{Escape}");
    expect(dialog).toBeVisible();
    const renameItem = within(dialog).getByRole("button", {
      name: "Rename item: Original item",
    });
    expect(renameItem).toHaveFocus();
    await user.keyboard("{Enter}");
    const itemEditor = within(dialog).getByRole("textbox", {
      name: "Checklist item name",
    });
    await user.clear(itemEditor);
    await user.type(itemEditor, "Updated item{Enter}");
    expect(
      within(dialog).getByRole("button", { name: "Rename item: Updated item" }),
    ).toHaveFocus();

    await user.click(
      within(dialog).getByRole("button", { name: "Checklist actions" }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: "Rename checklist" }),
    );
    const title = await within(dialog).findByRole("textbox", {
      name: "Checklist name",
    });
    await user.clear(title);
    expect(title).toHaveAccessibleName("Checklist name");
    await user.type(title, "Discarded{Escape}");
    expect(dialog).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Checklist actions" }),
    ).toHaveFocus();
  });

  beforeEach(() => {
    localStorage.clear();
  });

  it("adds a checklist with items and shows progress on the card", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");

    // Create a checklist via the section header button.
    fireEvent.click(within(dialog).getByText("Add checklist"));
    const checklistCard = within(dialog)
      .getByText("Checklist")
      .closest("[class*='rounded-lg border']");
    expect(checklistCard).not.toBeNull();

    // Add an item through the inline composer.
    const input = within(checklistCard as HTMLElement).getByPlaceholderText(
      "Add an item…",
    );
    fireEvent.change(input, { target: { value: "Draft the copy" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(within(dialog).getByText("Draft the copy")).toBeInTheDocument();

    // Toggle it done — the progress counter and the card badge flip to 1/1.
    fireEvent.click(
      within(dialog)
        .getByText("Draft the copy")
        .closest("li")!
        .querySelector("button") as HTMLButtonElement,
    );
    expect(within(dialog).getByText("1 of 1 task")).toBeInTheDocument();
    const badges = screen.getAllByTestId("card-checklist-badge");
    expect(badges.length).toBeGreaterThan(0);
    expect(badges[0].textContent).toBe("1/1");

    // The items area is capped (TASK-44): a long checklist scrolls inside
    // instead of stretching the card dialog beyond the viewport.
    expect(
      within(dialog).getByText("Draft the copy").closest("ul"),
    ).toHaveClass("max-h-48", "overflow-y-auto");
  });

  it("collapses one checklist without hiding the others", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");

    // Two checklists, one item each.
    fireEvent.click(within(dialog).getByText("Add checklist"));
    let input = within(dialog).getAllByPlaceholderText("Add an item…")[0];
    fireEvent.change(input, { target: { value: "First item" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    fireEvent.click(within(dialog).getByText("Add checklist"));
    input = within(dialog).getAllByPlaceholderText("Add an item…")[1];
    fireEvent.change(input, { target: { value: "Second item" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    // Both checklists share the default title; toggle the first one.
    const toggles = within(dialog).getAllByRole("button", {
      name: "Checklist",
    });
    expect(toggles).toHaveLength(2);
    fireEvent.click(toggles[0]);

    expect(toggles[0]).toHaveAttribute("aria-expanded", "false");
    expect(within(dialog).queryByText("First item")).toBeNull();
    expect(within(dialog).getByText("Second item")).toBeInTheDocument();
    // The progress line stays readable while folded.
    expect(within(dialog).getAllByText("0 of 1 task")).toHaveLength(2);

    fireEvent.click(toggles[0]);
    expect(within(dialog).getByText("First item")).toBeInTheDocument();
  });

  it("asks for confirmation before deleting a checklist", async () => {
    const user = userEvent.setup();
    const dialog = await openCardDialog("Design the new onboarding flow");

    await user.click(within(dialog).getByText("Add checklist"));
    const input = within(dialog).getByPlaceholderText("Add an item…");
    fireEvent.change(input, { target: { value: "Draft the copy" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    // Open the checklist menu and hit Delete.
    await user.click(within(dialog).getByLabelText("Checklist actions"));
    await user.click(await screen.findByText("Delete checklist"));

    // The confirm dialog appears with the item count…
    const confirm = await screen.findByRole("dialog", {
      name: /Delete this checklist/i,
    });
    expect(
      within(confirm).getByText(/1 item will be deleted/),
    ).toBeInTheDocument();

    // …Escape keeps the checklist and restores the menu trigger…
    await user.keyboard("{Escape}");
    expect(within(dialog).getByText("Draft the copy")).toBeInTheDocument();
    await waitFor(() =>
      expect(within(dialog).getByLabelText("Checklist actions")).toHaveFocus(),
    );

    // …and confirming removes it.
    await user.click(within(dialog).getByLabelText("Checklist actions"));
    await user.click(await screen.findByText("Delete checklist"));
    const confirmAgain = await screen.findByRole("dialog", {
      name: /Delete this checklist/i,
    });
    await user.click(within(confirmAgain).getByText("Delete", { exact: true }));
    expect(
      within(dialog).queryByText("Draft the copy"),
    ).not.toBeInTheDocument();
  });
});

describe("CardDialog duplicate (column limits)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  function seedBoard(wipLimit?: number) {
    localStorage.setItem(
      "janosik-boards",
      JSON.stringify([
        {
          id: "b-1",
          title: "Limits board",
          columns: [
            {
              id: "col-1",
              title: "Packed",
              cardIds: ["card-1"],
              wipLimit,
              createdAt: 0,
            },
          ],
          cards: {
            "card-1": {
              id: "card-1",
              title: "Packed card",
              labelIds: [],
              createdAt: 0,
              updatedAt: 0,
            },
          },
          labels: [],
          createdAt: 0,
          updatedAt: 0,
        },
      ]),
    );
  }

  it("disables Duplicate card when the column's WIP limit is reached", async () => {
    seedBoard(1);
    renderBoard();
    fireEvent.click(await screen.findByText("Packed card"));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Card actions" }),
    );
    const duplicate = await screen.findByRole("menuitem", {
      name: "Duplicate card",
    });
    expect(duplicate).toHaveAttribute("aria-disabled", "true");

    // The item stays selectable so mouse, keyboard and touch users get the
    // reason instead of a silently dead control.
    await userEvent.click(duplicate);
    expect(await screen.findByText(/WIP limit reached/i)).toBeInTheDocument();
  });

  it("keeps Duplicate card enabled while the column has room", async () => {
    seedBoard(undefined);
    renderBoard();
    fireEvent.click(await screen.findByText("Packed card"));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Card actions" }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Duplicate card" }),
    ).not.toHaveAttribute("aria-disabled");
  });
});

describe("CardDialog move (column limits)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  function seedBoard() {
    localStorage.setItem(
      "janosik-boards",
      JSON.stringify([
        {
          id: "b-1",
          title: "Limits board",
          columns: [
            { id: "col-1", title: "Home", cardIds: ["card-1"], createdAt: 0 },
            {
              id: "col-2",
              title: "Full",
              cardIds: ["card-2"],
              wipLimit: 1,
              createdAt: 0,
            },
            { id: "col-3", title: "Roomy", cardIds: [], createdAt: 0 },
          ],
          cards: {
            "card-1": {
              id: "card-1",
              title: "Moving card",
              labelIds: [],
              createdAt: 0,
              updatedAt: 0,
            },
            "card-2": {
              id: "card-2",
              title: "Occupant",
              labelIds: [],
              createdAt: 0,
              updatedAt: 0,
            },
          },
          labels: [],
          createdAt: 0,
          updatedAt: 0,
        },
      ]),
    );
  }

  it("disables the move target that is over its WIP limit", async () => {
    seedBoard();
    renderBoard();
    fireEvent.click(await screen.findByText("Moving card"));
    await screen.findByRole("dialog");
    // Radix DropdownMenu opens on pointerdown, not click.
    await userEvent.click(screen.getByRole("button", { name: "Home" }));

    // Radix menu items signal via aria-disabled, not the disabled attribute.
    const full = await screen.findByRole("menuitem", { name: /Full/ });
    expect(full).toHaveAttribute("aria-disabled", "true");
    expect(full).toHaveTextContent("1/1");
    expect(screen.getByRole("menuitem", { name: /Roomy/ })).not.toHaveAttribute(
      "aria-disabled",
    );
  });
});

describe("CardDialog delete confirmation (TASK-21.11)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("deletes the card through the nested confirmation", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Card actions" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Delete card" }),
    );
    const confirm = await screen.findByRole("dialog", {
      name: "Delete this card?",
    });
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Delete" }),
    );

    await waitFor(() =>
      expect(screen.queryByText("Design the new onboarding flow")).toBeNull(),
    );
  });

  it("drops a cancelled confirmation on reopen", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Card actions" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Delete card" }),
    );
    const confirm = await screen.findByRole("dialog", {
      name: "Delete this card?",
    });
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Cancel" }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Delete this card?" }),
    ).toBeNull();

    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(screen.getByText("Design the new onboarding flow"));
    await screen.findByRole("dialog");

    expect(
      screen.queryByRole("dialog", { name: "Delete this card?" }),
    ).toBeNull();
  });

  it("does not carry a pending delete onto the next card", async () => {
    renderCardSwitchHarness();
    const dialog = await screen.findByRole("dialog", { name: "Card details" });

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Card actions" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Delete card" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Delete this card?" }),
    ).toBeInTheDocument();

    // Navigating to another card while the confirmation is open must not
    // retarget the pending delete at the new card.
    // The modal aria-hides the rest of the page, so the harness control is
    // not in the accessibility tree; click it by its visible text.
    fireEvent.click(screen.getByText("switch card"));

    expect(
      screen.queryByRole("dialog", { name: "Delete this card?" }),
    ).toBeNull();
    expect(
      within(dialog).getByDisplayValue("Set up CI/CD pipeline"),
    ).toBeInTheDocument();
  });
});

describe("CardDialog archive", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("keeps the dialog open so the card can go back to the board at once", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Card actions" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Archive" }),
    );

    // The card leaves the board but the dialog stays, offering the restore.
    const openDialog = await screen.findByRole("dialog");
    await within(openDialog).findByRole("button", {
      name: "Send back to board",
    });
    expect(within(openDialog).getByLabelText("Title")).toBeInTheDocument();
  });
});

describe("CardDialog layout (fixed visual order)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("focuses the title when the card opens", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");
    await waitFor(() =>
      expect(within(dialog).getByLabelText("Title")).toHaveFocus(),
    );
  });

  it("keeps the title and labels above the content, with properties in the sidebar", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");
    const title = within(dialog).getByLabelText("Title");
    const labels = within(dialog).getByRole("button", { name: "Labels" });
    const content = within(dialog).getByTestId("card-dialog-content");
    const sidebar = within(dialog).getByRole("complementary");
    expect(
      title.compareDocumentPosition(labels) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      labels.compareDocumentPosition(content) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The aside comes first in the DOM so the mobile visual order (properties
    // above content) matches the reading/focus order; wide screens place it
    // in the right-hand grid column.
    expect(
      sidebar.compareDocumentPosition(content) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(content).getByText("Description")).toBeInTheDocument();
    expect(within(sidebar).getByText("Priority")).toBeInTheDocument();
    expect(within(sidebar).getByText("Due date")).toBeInTheDocument();
    expect(within(sidebar).getByTestId("card-dates")).toHaveTextContent(
      "Created",
    );
  });

  it("keeps copy link in the fixed dialog header", async () => {
    const dialog = await openCardDialog("Design the new onboarding flow");

    const button = within(dialog).getByTestId("card-copy-link");
    const keyRow = within(dialog).getByTestId("card-issue-key-row");
    expect(keyRow).toContainElement(button);
    const title = within(dialog).getByText("Card details");
    expect(button.closest(".overflow-y-auto")).toBeNull();
    expect(title.closest(".overflow-y-auto")).toBeNull();
  });
});

describe("CardDialog epic membership", () => {
  function seed(archived = false) {
    localStorage.clear();
    const board = createSeedBoard();
    board.epics = [
      {
        id: "checkout",
        title: "Checkout reliability",
        status: "active",
        color: "rose",
        position: 0,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "account",
        title: "Account cleanup",
        status: "completed",
        color: "rose",
        position: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    if (archived) {
      board.archivedAt = 2;
      const card = Object.values(board.cards).find(
        ({ title }) => title === "Design the new onboarding flow",
      )!;
      card.epicId = "checkout";
    }
    localStorage.setItem("janosik-boards", JSON.stringify([board]));
  }

  it("selects and clears with arrows and Enter, and returns focus on Escape", async () => {
    seed();
    const user = userEvent.setup();
    const dialog = await openCardDialog("Design the new onboarding flow");
    const picker = within(dialog).getByRole("combobox", {
      name: "Epic",
    });
    picker.focus();
    await user.keyboard("{ArrowDown}");
    const options = await screen.findByRole("listbox", { name: "Epic" });
    expect(
      within(options).queryByText("Account cleanup"),
    ).not.toBeInTheDocument();
    await user.keyboard("{ArrowUp}{Enter}");
    expect(picker).toHaveTextContent("Checkout reliability");
    expect(picker).toHaveFocus();
    await user.keyboard("{ArrowDown}{Escape}");
    expect(options).not.toBeInTheDocument();
    expect(dialog).toBeVisible();
    expect(picker).toHaveFocus();
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(picker).toHaveTextContent("No epic");
  });

  it("creates a title-only epic in place and updates the card", async () => {
    seed();
    const user = userEvent.setup();
    const dialog = await openCardDialog("Design the new onboarding flow");
    const picker = within(dialog).getByTestId("card-epic");
    await user.click(picker);
    await user.click(screen.getByRole("option", { name: "+ Epic…" }));
    const title = within(dialog).getByRole("textbox", { name: "Epic title" });
    await user.type(title, "  Launch checks ");
    await user.click(
      within(dialog).getByRole("button", { name: "Create and assign" }),
    );
    await waitFor(() => expect(picker).toHaveTextContent("Launch checks"));
    expect(picker).toHaveFocus();
    await user.click(picker);
    expect(
      screen.getByRole("option", { name: /Launch checks/ }),
    ).toHaveTextContent("0/1");
  });

  it("shows the epic as text in a read-only dialog", async () => {
    seed(true);
    const [board] = JSON.parse(
      localStorage.getItem("janosik-boards")!,
    ) as Board[];
    const card = Object.values(board.cards).find(
      ({ epicId }) => epicId === "checkout",
    )!;
    renderBoard(`/board/${board.id}?card=${card.id}`);
    expect(await screen.findByTestId("card-epic-readonly")).toHaveTextContent(
      "Checkout reliability",
    );
    expect(screen.queryByTestId("card-epic")).not.toBeInTheDocument();
  });
});
