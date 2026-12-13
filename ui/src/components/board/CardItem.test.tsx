import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { AuthContext } from "@/auth/AuthContext";
import { CardItem } from "@/components/board/CardItem";
import { UserProfileProvider } from "@/components/board/UserProfileDialog";
import {
  BoardLiveProvider,
  createBoardLive,
  type BoardLive,
} from "@/store/board-live";
import { LIMITS, type Card, type Label } from "@janosik/shared";

const baseCard: Card = {
  id: "c-1",
  title: "Short title",
  labelIds: [],
  createdAt: 1,
  updatedAt: 1,
};

function renderCard(
  card: Card = baseCard,
  labels: Label[] = [],
  highlight?: string,
  descriptionMatch?: boolean,
) {
  return render(
    <I18nProvider>
      <TooltipProvider>
        <CardItem
          card={card}
          labels={labels}
          highlight={highlight}
          descriptionMatch={descriptionMatch}
        />
      </TooltipProvider>
    </I18nProvider>,
  );
}

describe("CardItem title clamping", () => {
  it("renders the title with a test hook", () => {
    renderCard();
    expect(screen.getByTestId("card-title")).toHaveTextContent("Short title");
  });

  it("does not set the native tooltip when the title fits", () => {
    renderCard();
    // jsdom never lays out text, so scrollHeight === clientHeight — the
    // tooltip must stay off for short titles.
    expect(screen.getByTestId("card-title")).not.toHaveAttribute("title");
  });

  it("clamps the title to two lines (CSS is in place)", () => {
    renderCard({
      ...baseCard,
      title: Array.from({ length: 60 }, (_, i) => `word-${i}`).join(" "),
    });
    const title = screen.getByTestId("card-title");
    expect(title.className).toContain("line-clamp-2");
    expect(title.className).toContain("[overflow-wrap:anywhere]");
  });

  it("full title stays in the accessibility tree (CSS-only clip)", () => {
    const long = Array.from({ length: 60 }, (_, i) => `word-${i}`).join(" ");
    renderCard({ ...baseCard, title: long });
    expect(screen.getByTestId("card-title")).toHaveTextContent(long);
  });
});

describe("CardItem card activation", () => {
  it("opens the modal on click and Enter, and lets bulk selection win", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    const onToggleSelect = vi.fn();
    const card = { ...baseCard, title: "Selection card" };

    const { rerender } = render(
      <I18nProvider>
        <TooltipProvider>
          <CardItem card={card} labels={[]} onClick={onClick} readOnly />
        </TooltipProvider>
      </I18nProvider>,
    );
    const article = screen.getByTestId("card-title").closest("article")!;

    fireEvent.click(article);
    expect(onClick).toHaveBeenCalledExactlyOnceWith(card.id);

    const title = screen.getByRole("button", { name: card.title });
    title.focus();
    await user.keyboard("{Enter}");
    expect(onClick).toHaveBeenCalledTimes(2);

    await user.keyboard(" ");
    expect(onClick).toHaveBeenCalledTimes(3);

    rerender(
      <I18nProvider>
        <TooltipProvider>
          <CardItem
            card={card}
            labels={[]}
            onClick={onClick}
            onToggleSelect={onToggleSelect}
            selectionMode
          />
        </TooltipProvider>
      </I18nProvider>,
    );
    onClick.mockClear();
    fireEvent.click(article, { shiftKey: true });
    expect(onToggleSelect).toHaveBeenCalledExactlyOnceWith(card.id, true);
    expect(onClick).not.toHaveBeenCalled();
    fireEvent.doubleClick(article);
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe("CardItem fixed tile layout", () => {
  it("renders every card at the same fixed size", () => {
    renderCard();
    const card = screen.getByTestId("card-title").closest("article");
    expect(card?.className).toContain("h-[132px]");
    expect(card?.className).toContain("flex-col");
  });

  it("shows the human issue key above the title", () => {
    renderCard({ ...baseCard, issueKey: "JC-001" });
    const key = screen.getByTestId("card-issue-key");
    expect(key).toHaveTextContent("JC-001");
    // The key is a separate meta row, not part of the editable title.
    expect(screen.getByTestId("card-title")).not.toHaveTextContent("JC-001");
  });

  it("gives labelled cards a full-width, non-clipping label line", () => {
    renderCard(
      baseCard,
      Array.from({ length: 6 }, (_, i) => ({
        id: `l-${i}`,
        name: `label-${i}`,
        color: "slate" as const,
      })),
    );
    const title = screen.getByTestId("card-title");
    const labels = screen.getByTestId("card-labels");
    // The title keeps the first line; labels get their own full-width row so
    // names wrap/ellipsize as whole chips instead of being cut mid-word.
    expect(title.parentElement).not.toBe(labels.parentElement);
    expect(title.className).toContain("min-w-0");
    expect(title.className).toContain("flex-1");
    expect(labels.className).toContain("flex-wrap");
    expect(labels.className).not.toContain("whitespace-nowrap");
    // Keep the first chip row pinned to the top: `content-center` centers the
    // wrapped second row inside the 19px lane and clips both rows in half.
    expect(labels.className).toContain("content-start");
    expect(labels.className).not.toContain("content-center");
    expect(labels.children.length).toBe(6);
  });

  it("keeps the normal 75% title width on a phone when the card has no labels", () => {
    renderCard(baseCard, []);
    const title = screen.getByTestId("card-title");
    expect(title.className).toContain("w-3/4");
    // No label lane to protect, so the phone face must not reserve one.
    expect(title.className).not.toContain("max-md:w-1/2");
    expect(screen.queryByTestId("card-labels")).toBeNull();
  });

  it("renders the medium priority badge (the default is no longer hidden)", () => {
    renderCard();
    expect(screen.getByTestId("card-priority-badge")).toHaveAttribute(
      "data-priority",
      "medium",
    );
  });

  it("orders the rows: title+labels, due, meta with priority+assignee", () => {
    const live = createBoardLive();
    live.members.set("b-1", [
      {
        userId: "u-boris",
        displayName: "Boris",
        email: "boris@example.com",
        role: "MEMBER",
        expiresAt: null,
        avatarColor: null,
        avatarPath: null,
      },
    ]);
    render(
      <I18nProvider>
        <TooltipProvider>
          <BoardLiveProvider live={live}>
            <UserProfileProvider boardId="b-1">
              <AuthContext.Provider
                value={{
                  status: "authenticated",
                  user: {
                    id: "u-me",
                    email: "me@example.com",
                    displayName: "Me",
                    avatarColor: null,
                    avatarPath: null,
                    createdAt: 0,
                  },
                  login: async () => {},
                  register: async () => {},
                  updateUser: () => {},
                  logout: async () => {},
                }}
              >
                <CardItem
                  card={{
                    ...baseCard,
                    assigneeId: "u-boris",
                    dueDate: 4102444800000,
                    description: "Body",
                  }}
                  boardId="b-1"
                  labels={[{ id: "l-1", name: "Strategy", color: "blue" }]}
                />
              </AuthContext.Provider>
            </UserProfileProvider>
          </BoardLiveProvider>
        </TooltipProvider>
      </I18nProvider>,
    );

    const card = screen.getByTestId("card-title").closest("article");
    const rowOf = (id: string) => {
      const el = card?.querySelector(`[data-testid='${id}']`);
      expect(el).not.toBeNull();
      return Array.from(card?.children ?? []).find((child) =>
        child.contains(el as Node),
      );
    };
    // First line: the title shares the row with the due badge on a labelled
    // card, freeing a full-width row for the label chips.
    expect(rowOf("card-due-badge")).toBe(rowOf("card-title"));
    // Second line: the label chips.
    expect(rowOf("card-labels")).not.toBe(rowOf("card-title"));
    // Third line: meta badges and the priority + assignee pair together.
    const meta = rowOf("card-description-badge");
    expect(meta).toBe(rowOf("card-priority-badge"));
    expect(meta).toBe(rowOf("card-assignee"));
    // Attachments no longer own a badge on the face.
    expect(
      card?.querySelector("[data-testid='card-attachments-badge']"),
    ).toBeNull();
  });
});

describe("CardItem search highlight", () => {
  it("wraps the matched substring in the title in a <mark>", () => {
    renderCard({ ...baseCard, title: "Buy Milk tomorrow" }, [], "milk");
    const mark = screen.getByTestId("card-title").querySelector("mark");
    expect(mark).not.toBeNull();
    expect(mark).toHaveTextContent("Milk");
  });

  it("does not highlight without a query", () => {
    renderCard();
    expect(screen.getByTestId("card-title").querySelector("mark")).toBeNull();
  });

  it("marks the description badge for a description-only match", () => {
    renderCard({ ...baseCard, description: "Under the sofa" }, [], "sofa");
    expect(screen.getByTestId("card-description-badge")).toHaveAttribute(
      "data-highlight",
      "description",
    );
  });

  it("does not mark the description badge when only a checklist item matches", () => {
    renderCard(
      {
        ...baseCard,
        description: "Release notes",
        checklists: [
          {
            id: "cl-1",
            title: "DoD",
            items: [
              {
                id: "item-1",
                text: "run the widget migration",
                done: false,
              },
            ],
          },
        ],
      },
      [],
      "widget migration",
    );
    expect(screen.getByTestId("card-description-badge")).not.toHaveAttribute(
      "data-highlight",
    );
  });

  it("never claims a description-only match for a summary card", () => {
    // The read model ships the counter, not the body: a server-filtered hit
    // may name a checklist item or comment, so the face must not guess.
    renderCard(
      {
        ...baseCard,
        readModel: {
          descriptionChars: 120,
          checklistItemCount: 3,
          checklistDoneCount: 0,
          linkCount: 0,
          blocked: false,
          detailLoaded: false,
        },
      },
      [],
      "widget migration",
    );
    expect(screen.getByTestId("card-description-badge")).not.toHaveAttribute(
      "data-highlight",
    );
  });

  it("marks a summary card when the server proved a description match", () => {
    renderCard(
      {
        ...baseCard,
        readModel: {
          descriptionChars: 120,
          checklistItemCount: 3,
          checklistDoneCount: 0,
          linkCount: 0,
          blocked: false,
          detailLoaded: false,
        },
      },
      [],
      "sofa",
      true,
    );
    expect(screen.getByTestId("card-description-badge")).toHaveAttribute(
      "data-highlight",
      "description",
    );
  });
});

describe("CardItem render isolation (TASK-21.4)", () => {
  it("skips the re-render when its props are unchanged", () => {
    // Property reads on the card stand in for a render count: the memo
    // comparison itself never touches them, only the render body does.
    let reads = 0;
    const card = new Proxy(baseCard, {
      get(target, prop) {
        reads += 1;
        return target[prop as keyof Card];
      },
    });
    const labels: Label[] = [];
    const onClick = vi.fn();
    let bump = () => {};

    function Parent() {
      const [, setTick] = useState(0);
      bump = () => setTick((tick) => tick + 1);
      return <CardItem card={card} labels={labels} onClick={onClick} />;
    }

    render(
      <I18nProvider>
        <TooltipProvider>
          <Parent />
        </TooltipProvider>
      </I18nProvider>,
    );
    const afterMount = reads;
    expect(afterMount).toBeGreaterThan(0);

    // The column around a card re-renders on every board change; the card
    // must sit it out as long as nothing of its own changed.
    act(() => bump());
    expect(reads).toBe(afterMount);
  });
});

describe("CardItem hover duplicate (column limits)", () => {
  const base = {
    labels: [] as Label[],
    onDuplicate: vi.fn(),
    onArchive: vi.fn(),
  };

  it.each([
    { variant: "unlabelled", labels: [] },
    {
      variant: "labelled",
      labels: [{ id: "l-1", name: "Design", color: "blue" as const }],
    },
  ])(
    "keeps actions and archive confirmation beside the key on a $variant card",
    ({ labels }) => {
      render(
        <I18nProvider>
          <TooltipProvider>
            <CardItem
              card={{ ...baseCard, issueKey: "JC-001" }}
              {...base}
              labels={labels}
            />
          </TooltipProvider>
        </I18nProvider>,
      );

      const keyRow = screen.getByTestId("card-issue-key").parentElement!;
      expect(keyRow).not.toContainElement(screen.getByTestId("card-title"));
      if (labels.length) {
        expect(keyRow).not.toContainElement(screen.getByTestId("card-labels"));
      }

      // An absolutely positioned action can still overlap the title even when
      // it is rendered inside the key row. Keep the whole group in normal flow.
      const expectInKeyRow = (action: HTMLElement) => {
        expect(keyRow).toContainElement(action);
        expect(action.closest(".absolute")).toBeNull();
      };
      const archive = screen.getByTestId("card-archive");
      expectInKeyRow(archive);
      expectInKeyRow(screen.getByRole("button", { name: "Duplicate card" }));
      fireEvent.click(archive);
      expectInKeyRow(screen.getByTestId("card-archive-confirm"));
    },
  );

  it("enables the hover duplicate while the column has room", () => {
    render(
      <I18nProvider>
        <TooltipProvider>
          <CardItem card={baseCard} {...base} />
        </TooltipProvider>
      </I18nProvider>,
    );
    expect(
      screen.getByRole("button", { name: "Duplicate card" }),
    ).toBeEnabled();
  });

  it("disables the hover duplicate when the column is full", () => {
    render(
      <I18nProvider>
        <TooltipProvider>
          <CardItem
            card={baseCard}
            {...base}
            duplicateDisabled
            duplicateDisabledReason={`Column is full (${LIMITS.cardsPerColumn} cards)`}
          />
        </TooltipProvider>
      </I18nProvider>,
    );
    expect(
      screen.getByRole("button", { name: "Duplicate card" }),
    ).toBeDisabled();
  });
});

describe("CardItem touch (no-hover) quick actions", () => {
  it("drops the hover quick actions on touch — the dialog owns them", () => {
    render(
      <I18nProvider>
        <TooltipProvider>
          <CardItem
            card={baseCard}
            labels={[]}
            onDuplicate={vi.fn()}
            onArchive={vi.fn()}
          />
        </TooltipProvider>
      </I18nProvider>,
    );
    // `(hover: none)` devices: both quick actions are display:none — on
    // touch they used to be invisible yet still tappable.
    const actions = screen.getByRole("button", {
      name: "Archive",
    }).parentElement;
    expect(actions).toContainElement(
      screen.getByRole("button", { name: "Duplicate card" }),
    );
    expect(actions?.className).toContain("no-hover:hidden");
    expect(actions?.className).toContain("group-hover:opacity-100");
  });
});

describe("attribution (TASK-36)", () => {
  const ME = "u-me";

  function renderWithLive(live: BoardLive, card: Card = baseCard) {
    return render(
      <I18nProvider>
        <TooltipProvider>
          <BoardLiveProvider live={live}>
            <UserProfileProvider boardId="b-1">
              <AuthContext.Provider
                value={{
                  status: "authenticated",
                  user: {
                    id: ME,
                    email: "me@example.com",
                    displayName: "Me",
                    avatarColor: null,
                    avatarPath: null,
                    createdAt: 0,
                  },
                  login: async () => {},
                  register: async () => {},
                  updateUser: () => {},
                  logout: async () => {},
                }}
              >
                <CardItem card={card} labels={[]} />
              </AuthContext.Provider>
            </UserProfileProvider>
          </BoardLiveProvider>
        </TooltipProvider>
      </I18nProvider>,
    );
  }

  it("stays anonymous on my own edits", () => {
    const live = createBoardLive();
    live.attribution.stamp("b-1", ME, ["c-1"]);
    renderWithLive(live);

    expect(screen.queryByTestId("card-last-actor")).toBeNull();
    expect(screen.queryByTestId("user-avatar")).toBeNull();
  });

  it("paints the foreign change ring while the highlight lasts", () => {
    const live = createBoardLive();
    live.attribution.stamp("b-1", "u-boris", ["c-1"], { highlight: true });
    renderWithLive(live);

    const mark = document.querySelector("[data-foreign='u-boris']");
    expect(mark).not.toBeNull();
    expect(mark?.querySelector(".janosik-foreign-ring")).not.toBeNull();
    expect(mark?.querySelector(".janosik-foreign-dot")).not.toBeNull();
  });
});

describe("assignee badge (TASK-49)", () => {
  const MEMBER = {
    userId: "u-boris",
    displayName: "Boris",
    email: "boris@example.com",
    role: "MEMBER" as const,
    expiresAt: null,
    avatarColor: null,
    avatarPath: null,
  };

  function renderWithLive(live: BoardLive, card: Card = baseCard) {
    return render(
      <I18nProvider>
        <TooltipProvider>
          <BoardLiveProvider live={live}>
            <UserProfileProvider boardId="b-1">
              <AuthContext.Provider
                value={{
                  status: "authenticated",
                  user: {
                    id: "u-me",
                    email: "me@example.com",
                    displayName: "Me",
                    avatarColor: null,
                    avatarPath: null,
                    createdAt: 0,
                  },
                  login: async () => {},
                  register: async () => {},
                  updateUser: () => {},
                  logout: async () => {},
                }}
              >
                <CardItem card={card} boardId="b-1" labels={[]} />
              </AuthContext.Provider>
            </UserProfileProvider>
          </BoardLiveProvider>
        </TooltipProvider>
      </I18nProvider>,
    );
  }

  it("shows the assignee's avatar in the corner", () => {
    const live = createBoardLive();
    live.members.set("b-1", [MEMBER]);
    renderWithLive(live, { ...baseCard, assigneeId: "u-boris" });

    expect(screen.getByTestId("card-assignee")).toBeInTheDocument();
    expect(screen.getByTestId("card-assignee")).toHaveAccessibleName(
      "Assigned to Boris B",
    );
    expect(screen.getByTestId("user-avatar")).toHaveAttribute(
      "aria-label",
      "Boris",
    );
    // The initials are decorative; hiding them keeps the visible text out of
    // the button name and clears axe label-content-name-mismatch (H5).
    expect(screen.getByTestId("user-avatar").parentElement).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  });

  it("opens the assignee's profile from the badge", () => {
    const live = createBoardLive();
    live.members.set("b-1", [MEMBER]);
    renderWithLive(live, { ...baseCard, assigneeId: "u-boris" });

    fireEvent.click(screen.getByTestId("card-assignee"));

    expect(screen.getByTestId("user-profile-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("user-profile-name")).toHaveTextContent("Boris");
  });

  it("renders nothing while the card is unassigned", () => {
    const live = createBoardLive();
    live.members.set("b-1", [MEMBER]);
    renderWithLive(live);

    expect(screen.queryByTestId("card-assignee")).toBeNull();
  });

  it("hides an assignee the roster no longer contains (L35)", () => {
    const live = createBoardLive();
    live.members.set("b-1", []);
    renderWithLive(live, { ...baseCard, assigneeId: "u-removed" });

    // The dialog says Unassigned for this card; the face must agree.
    expect(screen.queryByTestId("card-assignee")).toBeNull();
  });
});

describe("CardItem selection checkbox", () => {
  function renderSelectable(selected: boolean) {
    return render(
      <I18nProvider>
        <TooltipProvider>
          <CardItem
            card={baseCard}
            labels={[]}
            selectionMode
            selected={selected}
            onToggleSelect={vi.fn()}
          />
        </TooltipProvider>
      </I18nProvider>,
    );
  }

  it("keeps the checked primary fill, so the white check stays visible", () => {
    renderSelectable(true);
    const checkbox = screen.getByRole("checkbox", {
      name: "Deselect Short title",
    });
    expect(checkbox).toHaveClass("bg-primary");
    expect(checkbox).not.toHaveClass("bg-card");
  });

  it("keeps the unchecked box opaque on the card", () => {
    renderSelectable(false);
    const checkbox = screen.getByRole("checkbox", {
      name: "Select Short title",
    });
    expect(checkbox).toHaveClass("bg-card");
    expect(checkbox).not.toHaveClass("bg-primary");
  });
});
