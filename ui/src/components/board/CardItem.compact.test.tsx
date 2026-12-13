import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { CardItem } from "@/components/board/CardItem";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { BoardLiveProvider, createBoardLive } from "@/store/board-live";
import type { CardLinkFacts } from "@/utils/links";
import type { Card, Label } from "@janosik/shared";

const setCardAssign = vi.hoisted(() => vi.fn());

vi.mock("@/store/BoardContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/store/BoardContext")>();
  return {
    ...actual,
    useBoardActions: () => ({ setCardAssign }),
  };
});

/**
 * TASK-142: the compact card face. It keeps the swarm-readable signal
 * (title, labels as dots, blocked marker, checklist progress, priority,
 * assignee) and drops the full-face chrome — the point is fewer DOM nodes
 * per card and a shorter tile, with the details still one click away.
 */

const labels: Label[] = [
  { id: "l-1", name: "design", color: "fuchsia" },
  { id: "l-2", name: "bug", color: "red" },
];

const richCard: Card = {
  id: "c-rich",
  title: "Design the swarm watch wall",
  labelIds: ["l-1", "l-2"],
  priority: "high",
  dueDate: 4102444800000,
  description: "Watch a swarm of agents work the board.",
  assigneeId: "u-boris",
  checklists: [
    {
      id: "cl-1",
      title: "Steps",
      items: [
        { id: "i-1", text: "reproduce", done: true },
        { id: "i-2", text: "verify", done: false },
      ],
    },
  ],
  createdAt: 1,
  updatedAt: 1,
};

const blockedFacts: CardLinkFacts = {
  outgoing: [],
  incoming: [],
  degree: 1,
  blocked: true,
};

function wrap(ui: React.ReactNode) {
  const live = createBoardLive();
  live.members.set("b-1", [
    {
      userId: "u-boris",
      email: "boris@example.com",
      displayName: "Boris",
      role: "MEMBER" as const,
      avatarColor: null,
      avatarPath: null,
      expiresAt: null,
    },
  ]);
  return (
    <I18nProvider>
      <BoardLiveProvider live={live}>
        <TooltipProvider>{ui}</TooltipProvider>
      </BoardLiveProvider>
    </I18nProvider>
  );
}

function renderCard(
  card: Card = richCard,
  props: Partial<React.ComponentProps<typeof CardItem>> = {},
) {
  return render(
    wrap(<CardItem card={card} labels={labels} boardId="b-1" {...props} />),
  );
}

function face(): HTMLElement {
  return screen.getByTestId("card-title").closest("article") as HTMLElement;
}

describe("Card and epic keys", () => {
  it.each([false, true])(
    "keeps viewer copy buttons separate from the open action (compact=%s)",
    async (compact) => {
      const user = userEvent.setup();
      const onClick = vi.fn();
      renderCard(
        { ...richCard, issueKey: "JC-465", epicId: "workspace" },
        {
          compact,
          readOnly: true,
          onClick,
          epicChip: {
            code: "EP-18",
            issueNumber: 18,
            title: "Website",
            completed: false,
          },
        },
      );
      const title = screen.getByRole("button", { name: richCard.title });
      expect(
        face().querySelector(':is(button, [role="button"]) button'),
      ).toBeNull();
      expect(face()).not.toHaveAttribute("role", "button");
      const copy = screen.getByRole("button", { name: /JC-465/ });
      copy.focus();
      await user.keyboard("{Enter}");
      expect(await navigator.clipboard.readText()).toContain("?cardKey=JC-465");
      expect(onClick).not.toHaveBeenCalled();
      title.focus();
      await user.keyboard(" ");
      expect(onClick).toHaveBeenCalledExactlyOnceWith(richCard.id);
    },
  );

  it("uses the epic id while its displayed code is provisional", async () => {
    const user = userEvent.setup();
    renderCard(
      { ...richCard, issueKey: "JC-465", epicId: "workspace" },
      {
        epicChip: {
          code: "EP-1",
          title: "Website extraction",
          completed: false,
        },
      },
    );
    await user.click(screen.getByTestId("board-copy-epic-link"));
    expect(await navigator.clipboard.readText()).toBe(
      window.location.origin + "/board/b-1?epic=workspace",
    );
  });

  it.each([false, true])(
    "keeps both keys on top and copies their own links (compact=%s)",
    async (compact) => {
      const user = userEvent.setup();
      const onClick = vi.fn();
      renderCard(
        { ...richCard, issueKey: "JC-465", epicId: "workspace" },
        {
          compact,
          onClick,
          epicChip: {
            issueNumber: 18,
            code: "EP-18",
            title: "Website extraction",
            completed: false,
          },
        },
      );

      const key = screen.getByTestId("card-issue-key");
      const chip = screen.getByTestId("card-epic-chip");
      expect(key.nextElementSibling).toContainElement(chip);
      expect(chip.querySelector(".sr-only")).toHaveTextContent(
        "Website extraction",
      );
      expect(chip.querySelector(".truncate")).toBeNull();
      if (!compact) {
        expect(key.parentElement).not.toContainElement(
          screen.getByTestId("card-checklist-badge"),
        );
      }

      const copy = screen.getByTestId("board-copy-card-link");
      expect(copy).toHaveAccessibleName(/JC-465/);
      await user.click(copy);
      expect(await navigator.clipboard.readText()).toBe(
        window.location.origin + "/board/b-1?cardKey=JC-465",
      );
      expect(copy.querySelector("svg.lucide-check")).toBeInTheDocument();
      const epicCopy = screen.getByTestId("board-copy-epic-link");
      expect(epicCopy).toHaveAccessibleName(/EP-18/);
      epicCopy.focus();
      await user.keyboard("{Enter}");
      expect(await navigator.clipboard.readText()).toBe(
        window.location.origin + "/board/b-1?epicKey=EP-18",
      );
      expect(onClick).not.toHaveBeenCalled();
    },
  );
});

describe("CardItem compact face (TASK-142)", () => {
  it("renders a two-line 64px tile instead of the 132px full tile", () => {
    renderCard(richCard, { compact: true });
    expect(face().className).toContain("h-16");
    expect(face().className).not.toContain("h-[132px]");
  });

  it("keeps the issue key above the title on the compact face", () => {
    renderCard({ ...richCard, issueKey: "JC-001" }, { compact: true });
    const key = screen.getByTestId("card-issue-key");
    const title = screen.getByTestId("card-title");
    expect(key).toHaveTextContent("JC-001");
    // Separate rows: key and meta share the first row, the title owns the
    // second one end-to-end.
    expect(key.parentElement?.nextElementSibling).toBe(title);
  });

  it("keeps the swarm-readable signal", () => {
    renderCard(richCard, { compact: true, linkFacts: blockedFacts });

    expect(screen.getByTestId("card-title")).toHaveTextContent(
      "Design the swarm watch wall",
    );
    // Labels collapse to colour dots (no chip text on the compact face).
    expect(screen.getByTestId("card-labels").children).toHaveLength(2);
    expect(screen.getByTestId("card-blocked")).toBeInTheDocument();
    expect(screen.getByTestId("card-checklist-badge")).toHaveTextContent("1/2");
    expect(screen.getByTestId("card-priority-badge")).toHaveAttribute(
      "data-priority",
      "high",
    );
    expect(screen.getByTestId("card-assignee")).toBeInTheDocument();
  });

  it("right-aligns all meta signals in one group above the title", () => {
    renderCard(richCard, { compact: true, linkFacts: blockedFacts });

    const title = screen.getByTestId("card-title");
    const meta = screen.getByTestId("card-compact-meta");

    // Meta right-aligns in the space left by the two keys. The title
    // owns the whole second row and truncates.
    expect(title.className).toContain("w-full");
    expect(title.className).toContain("truncate");
    expect(meta.className).toContain("ml-auto");
    expect(meta.className).toContain("justify-end");
    expect(meta.parentElement?.nextElementSibling).toBe(title);

    for (const testId of [
      "card-labels",
      "card-blocked",
      "card-checklist-badge",
      "card-priority-badge",
      "card-assignee",
    ]) {
      expect(meta).toContainElement(screen.getByTestId(testId));
    }
  });

  it("puts the epic chip on the key row, between the key and meta", () => {
    renderCard(richCard, {
      compact: true,
      epicChip: {
        code: "EP-5",
        title: "Janosik — единая правая панель для работы на доске",
        completed: false,
      },
    });

    const key = screen.getByTestId("card-issue-key");
    const chip = screen.getByTestId("card-epic-chip");
    const meta = screen.getByTestId("card-compact-meta");

    expect(key.parentElement).toContainElement(chip);
    expect(key.nextElementSibling).toContainElement(chip);
    expect(chip.parentElement?.nextElementSibling).toBe(meta);
    // The row only needs the short epic code; the full name stays in the
    // tooltip so the title keeps its own full-width row.
    expect(chip).toHaveTextContent("EP-5");
    expect(chip.querySelector(".truncate")).toBeNull();
    expect(chip.querySelector(".sr-only")).toHaveTextContent("Janosik");
  });

  it("keeps the empty assignee inside the compact meta group", () => {
    renderCard(
      { ...richCard, assigneeId: undefined },
      { compact: true, canAssign: true },
    );

    const meta = screen.getByTestId("card-compact-meta");
    const empty = screen.getByTestId("card-empty-assignee");

    expect(meta).toContainElement(empty);
    // The title row owns the free space now; the old action-lane margin would
    // only make the meta group wider than the card.
    expect(empty.className).not.toContain("mr-10");
  });

  it("drops the full-face chrome: hover actions, due and description badges", () => {
    renderCard(richCard, {
      compact: true,
      onDuplicate: vi.fn(),
      onArchive: vi.fn(),
    });

    expect(screen.queryByRole("button", { name: "Duplicate card" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    expect(screen.queryByTestId("card-due-badge")).toBeNull();
    expect(screen.queryByTestId("card-description-badge")).toBeNull();
  });

  it("renders fewer DOM nodes than the full face for the same card", () => {
    const first = render(wrap(<CardItem card={richCard} labels={labels} />));
    const fullNodes = first.container.querySelectorAll("article *").length;
    first.unmount();

    const second = render(
      wrap(<CardItem card={richCard} labels={labels} compact />),
    );
    const compactNodes = second.container.querySelectorAll("article *").length;

    expect(fullNodes).toBeGreaterThan(compactNodes);
    // The compact tile is a small fraction of the full face's node count.
    expect(compactNodes).toBeLessThan(fullNodes / 2);
  });

  it("stays clickable — the dialog opens from the compact face", () => {
    const onClick = vi.fn();
    renderCard(richCard, { compact: true, onClick });

    fireEvent.click(screen.getByTestId("card-title"));
    expect(onClick).toHaveBeenCalledWith("c-rich");
  });

  it("keeps the j/k cursor ring on the compact tile", () => {
    renderCard(richCard, { compact: true, isCursor: true });
    expect(face().className).toContain("ring-primary/60");
  });
});
