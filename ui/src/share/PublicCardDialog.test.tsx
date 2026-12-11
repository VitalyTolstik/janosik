import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type {
  AttachmentDto,
  Board,
  BoardMemberDto,
  Card,
  CommentDto,
  CommentPage,
} from "@janosik/shared";
import { UserProfileProvider } from "@/components/board/UserProfileDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { BoardLiveProvider, createBoardLive } from "@/store/board-live";
import { PublicCardDialog } from "./PublicCardDialog";

/**
 * The public card panel (TASK-58) is read-only and runs without a session.
 * These regressions cover the two QA findings around long descriptions and
 * the comment page cap: the comments API is newest-first with an opaque
 * `nextCursor`, and the dialog used to discard it after the first 50 rows.
 */

const LONG_LINK = `https://example.test/${"a".repeat(120)}`;
const INTERNAL_ATTACHMENT = "/api/v1/attachments/abc/content";

function board(cardOverrides: Partial<Card> = {}): Board {
  return {
    id: "b1",
    title: "Shared board",
    columns: [{ id: "c1", title: "Todo", cardIds: ["k1"], createdAt: 1 }],
    cards: {
      k1: {
        id: "k1",
        title: "Read me",
        labelIds: [],
        createdAt: 1,
        updatedAt: 1,
        ...cardOverrides,
      },
    },
    labels: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

function comment(index: number): CommentDto {
  return {
    id: `comment-${index}`,
    cardId: "k1",
    authorId: "u1",
    authorName: "Ann",
    text: `QA-COMMENT-${index}`,
    kind: "note",
    actorType: "human",
    createdAt: index,
  };
}

function commentPage(items: CommentDto[], nextCursor: string | null): Response {
  return new Response(
    JSON.stringify({ items, nextCursor } satisfies CommentPage),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
}

/** Wait for the lazy MDX viewer to replace its plain-text fallback. */
async function waitForMarkdown(container: HTMLElement): Promise<void> {
  await waitFor(
    () => expect(container.querySelector(".janosik-md-content")).not.toBeNull(),
    { timeout: 5_000 },
  );
}

function renderDialog(
  cardBoard: Board,
  {
    includeComments = false,
    includeAttachments = false,
    members = [],
  }: {
    includeComments?: boolean;
    includeAttachments?: boolean;
    members?: BoardMemberDto[];
  } = {},
) {
  const live = createBoardLive();
  live.members.set(cardBoard.id, members);
  return render(
    <I18nProvider>
      <TooltipProvider>
        <BoardLiveProvider live={live}>
          <UserProfileProvider boardId={cardBoard.id} publicView>
            <PublicCardDialog
              token="tok"
              board={cardBoard}
              members={members}
              cardId="k1"
              includeComments={includeComments}
              includeAttachments={includeAttachments}
              onClose={() => {}}
            />
          </UserProfileProvider>
        </BoardLiveProvider>
      </TooltipProvider>
    </I18nProvider>,
  );
}

beforeEach(() => {
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("PublicCardDialog", () => {
  it("keeps a long unbroken description inside the 390 px dialog", () => {
    // jsdom has no layout engine, so pin the QA width and guard the wrapping
    // classes that keep the measured 1084 px row from blowing out the 356 px
    // dialog. `wrap-anywhere` is the anywhere-semantics utility; plain
    // `break-words` would lose to it/emit differently in the cascade.
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    try {
      renderDialog(board({ description: LONG_LINK }));

      const description = screen.getByTestId("public-description");
      expect(description).toHaveTextContent(LONG_LINK);
      // The wrapper owns the overflow contract in both the plain-text
      // fallback and the real MDX surface; the content itself also wraps via
      // MDXEditor's own `overflow-wrap: anywhere`.
      expect(description).toHaveClass("min-w-0", "max-w-full", "wrap-anywhere");
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalWidth,
      });
    }
  });

  it("renders a mention as plain @name without the raw token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        commentPage(
          [
            {
              ...comment(1),
              text: "Hi [@Ann](https://janosik.invalid/mention/u1)!",
            },
          ],
          null,
        ),
      ),
    );

    renderDialog(board(), { includeComments: true });

    const list = await screen.findByTestId("public-comments");
    expect(within(list).getByText("Hi @Ann!")).toBeVisible();
    expect(within(list).queryByRole("link")).toBeNull();
    expect(within(list).queryByText(/janosik\.invalid/)).toBeNull();
  });

  it("renders prose with emoji and keeps formatted comments rich", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        commentPage(
          [
            { ...comment(1), text: "Thanks :thumbsup:" },
            {
              ...comment(2),
              text: "**Important** — see https://example.test/docs.",
            },
          ],
          null,
        ),
      ),
    );
    renderDialog(board(), { includeComments: true });

    const list = await screen.findByTestId("public-comments");
    const plain = within(list).getByText("Thanks 👍");
    expect(plain).toHaveAttribute("data-testid", "public-comment-text");
    const link = await within(list).findByRole("link", {
      name: "https://example.test/docs",
    });
    expect(link).toHaveAttribute("href", "https://example.test/docs");
    expect(
      within(list).getByText("Important").closest("strong"),
    ).not.toBeNull();
    expect(
      within(list).getByRole("textbox", { name: "Comment 2" }),
    ).toHaveAttribute("aria-readonly", "true");
    expect(within(list).queryByLabelText("Comments")).toBeNull();
  });

  it("opens the read-only profile from a description mention", async () => {
    const ann: BoardMemberDto = {
      userId: "u1",
      displayName: "Ann",
      email: "",
      role: "VIEWER",
      expiresAt: null,
      avatarColor: null,
      avatarPath: null,
    };
    renderDialog(
      board({
        description:
          "Ping [@Ann](https://janosik.invalid/mention/u1) about the launch.",
      }),
      { members: [ann] },
    );

    const description = screen.getByTestId("public-description");
    await waitForMarkdown(description);
    expect(description).toHaveTextContent("Ping @Ann about the launch.");
    expect(description).not.toHaveTextContent("janosik.invalid");
    const anchor = within(description).getByRole("link", { name: "@Ann" });
    expect(anchor).toHaveAttribute(
      "href",
      "https://janosik.invalid/mention/u1",
    );

    fireEvent.click(anchor);

    expect(screen.getByTestId("user-profile-dialog")).toBeVisible();
    expect(screen.getByTestId("user-profile-name")).toHaveTextContent("Ann");
    // The sanitized public roster has no role/email/access facts to show.
    expect(screen.queryByTestId("user-profile-facts")).toBeNull();
    expect(screen.queryByTestId("user-profile-status")).toBeNull();
  });

  it("keeps an unknown pasted mention inert in the public description", async () => {
    renderDialog(
      board({
        description:
          "Ping [@Ghost](https://janosik.invalid/mention/ghost) about the launch.",
      }),
    );

    const description = screen.getByTestId("public-description");
    await waitForMarkdown(description);
    expect(description).toHaveTextContent("Ping @Ghost about the launch.");
    expect(within(description).queryByRole("link")).toBeNull();
    expect(description).not.toHaveTextContent("janosik.invalid");
  });

  it("keeps a mention hidden in a code span inert and unlinked", async () => {
    renderDialog(
      board({
        description:
          "Sample: `[@Ann](https://janosik.invalid/mention/u1)` stays code.",
      }),
    );

    const description = screen.getByTestId("public-description");
    await waitForMarkdown(description);
    expect(description).toHaveTextContent("@Ann");
    expect(within(description).queryByRole("link")).toBeNull();
    expect(description).not.toHaveTextContent("janosik.invalid");
  });

  it("loads a description image through the share attachment URL", async () => {
    // jsdom never fetches images, so MDXEditor's lazy image would suspend on
    // its placeholder forever. A src assignment completing immediately is
    // enough for the viewer to paint the real <img>.
    vi.stubGlobal(
      "Image",
      class {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_value: string) {
          queueMicrotask(() => this.onload?.());
        }
      } as unknown as typeof Image,
    );
    renderDialog(board({ description: `![shot](${INTERNAL_ATTACHMENT})` }), {
      includeAttachments: true,
    });

    const description = screen.getByTestId("public-description");
    await waitForMarkdown(description);
    await waitFor(() =>
      expect(description.querySelector("img")).toHaveAttribute(
        "src",
        "http://api.test/api/v1/share/tok/attachments/abc/content",
      ),
    );
  });

  it("plays an included media directive without the session client", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://api.test");
      const body = url.pathname.endsWith("/attachments") ? [] : null;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderDialog(
      board({ description: `::video{src="${INTERNAL_ATTACHMENT}"}` }),
      { includeAttachments: true },
    );

    const description = screen.getByTestId("public-description");
    await waitForMarkdown(description);
    await waitFor(() =>
      expect(description.querySelector("video")).toHaveAttribute(
        "src",
        "http://api.test/api/v1/share/tok/attachments/abc/content",
      ),
    );
    // The public player must never resolve the blob through the signed-in
    // attachment client (that call is `/api/v1/attachments/:id/content`).
    const requested = fetchMock.mock.calls.map(([input]) =>
      String(input instanceof URL ? input.href : input),
    );
    expect(requested.some((url) => url.includes("/api/v1/attachments/"))).toBe(
      false,
    );
  });

  it("strips attachment embeds when the share hides attachments", async () => {
    renderDialog(
      board({
        description: [
          `![shot](${INTERNAL_ATTACHMENT})`,
          `[notes.pdf](${INTERNAL_ATTACHMENT})`,
          `::video{src="${INTERNAL_ATTACHMENT}"}`,
          "Visible **body**",
        ].join("\n\n"),
      }),
      { includeAttachments: false },
    );

    const description = screen.getByTestId("public-description");
    await waitForMarkdown(description);
    expect(description.querySelector("img")).toBeNull();
    expect(description.querySelector("video")).toBeNull();
    expect(description).toHaveTextContent("notes.pdf");
    expect(description).toHaveTextContent("Visible body");
    expect(description).not.toHaveTextContent("/attachments/");
  });

  it("loads older public comments instead of stopping at the first 50", async () => {
    const firstPage = Array.from({ length: 50 }, (_, index) =>
      comment(54 - index),
    );
    const olderPage = Array.from({ length: 5 }, (_, index) =>
      comment(4 - index),
    );
    let releaseOlder!: () => void;
    const olderGate = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.get("cursor") === null) {
        return commentPage(firstPage, "older-cursor");
      }
      await olderGate;
      return commentPage(olderPage, null);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderDialog(board(), { includeComments: true });

    const list = await screen.findByTestId("public-comments");
    const section = screen.getByRole("region", { name: "Comments" });
    expect(within(section).getByRole("list")).toBe(list);
    expect(within(list).getAllByRole("listitem")).toHaveLength(50);
    expect(within(list).getAllByTestId("public-comment-text")).toHaveLength(50);
    expect(list.querySelector(".janosik-md-content")).toBeNull();
    expect(screen.getByTestId("public-comments-count")).toHaveTextContent(
      "50 shown",
    );

    await userEvent.click(screen.getByTestId("public-comments-more"));
    expect(screen.getByTestId("public-comments-more")).toHaveTextContent(
      "Loading…",
    );

    await act(async () => releaseOlder());

    await waitFor(() =>
      expect(within(list).getAllByRole("listitem")).toHaveLength(55),
    );
    expect(screen.getByTestId("public-comments-count")).toHaveTextContent(
      "55 shown",
    );
    expect(screen.queryByTestId("public-comments-more")).toBeNull();
    expect(within(list).getByText("QA-COMMENT-0")).toBeInTheDocument();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondUrl = new URL(String(fetchMock.mock.calls[1]![0]));
    expect(secondUrl.pathname).toBe("/api/v1/share/tok/cards/k1/comments");
    expect(secondUrl.searchParams.get("cursor")).toBe("older-cursor");
    expect(secondUrl.searchParams.get("limit")).toBe("50");
  });

  it("shows an alert and keeps the retry when older comments fail", async () => {
    const firstPage = Array.from({ length: 50 }, (_, index) =>
      comment(54 - index),
    );
    const olderPage = Array.from({ length: 5 }, (_, index) =>
      comment(4 - index),
    );
    let calls = 0;
    vi.stubGlobal("fetch", () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(commentPage(firstPage, "cursor"));
      if (calls === 2) {
        return Promise.resolve(
          new Response(JSON.stringify({ message: "down" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(commentPage(olderPage, null));
    });

    renderDialog(board(), { includeComments: true });
    const list = await screen.findByTestId("public-comments");
    await userEvent.click(screen.getByTestId("public-comments-more"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't load older comments.",
    );
    expect(screen.getByTestId("public-comments-more")).toHaveTextContent(
      "Load older comments",
    );

    await userEvent.click(screen.getByTestId("public-comments-more"));
    await waitFor(() =>
      expect(within(list).getAllByRole("listitem")).toHaveLength(55),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls).toBe(3);
  });

  it("wraps long titles, checklist lines and attachment names", async () => {
    const longTitle = `https://title.test/${"t".repeat(120)}`;
    const longChecklist = `https://check.test/${"c".repeat(120)}`;
    const longFileName = `https://file.test/${"f".repeat(120)}.txt`;
    const attachment: AttachmentDto = {
      id: "a1",
      cardId: "k1",
      fileName: longFileName,
      mimeType: "text/plain",
      sizeBytes: 1,
      uploadedById: "u1",
      createdAt: 1,
      transcodeStatus: "none",
      hasThumbnail: false,
      hasPoster: false,
    };
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(JSON.stringify([attachment]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    renderDialog(
      board({
        title: longTitle,
        checklists: [
          {
            id: "cl1",
            title: "Checklist",
            items: [{ id: "i1", text: longChecklist, done: false }],
          },
        ],
      }),
      { includeAttachments: true },
    );

    const title = screen.getByText(longTitle);
    expect(title).toHaveClass("min-w-0", "max-w-full", "wrap-anywhere");

    const item = screen.getByText(longChecklist);
    expect(item).toHaveClass("min-w-0", "wrap-anywhere");

    const fileName = await screen.findByText(longFileName);
    expect(fileName).toHaveClass("min-w-0", "wrap-anywhere");
  });

  it("shows a retry when the initial comment load fails", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", () => {
      calls += 1;
      return Promise.resolve(
        calls === 1
          ? new Response(JSON.stringify({ message: "down" }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            })
          : commentPage([comment(1)], null),
      );
    });

    renderDialog(board(), { includeComments: true });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't load comments.",
    );
    await userEvent.click(screen.getByTestId("public-comments-retry"));

    expect(await screen.findByTestId("public-comments")).toHaveTextContent(
      "QA-COMMENT-1",
    );
    expect(calls).toBe(2);
  });
});
