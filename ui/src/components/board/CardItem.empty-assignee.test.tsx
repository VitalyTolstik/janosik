import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { DndContext, MouseSensor, useSensor, useSensors } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CardItem } from "@/components/board/CardItem";
import { SortableCard } from "@/components/board/SortableCard";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import {
  BoardLiveProvider,
  createBoardLive,
  type BoardLive,
} from "@/store/board-live";
import type { Card, Label } from "@janosik/shared";

const setCardAssign = vi.hoisted(() => vi.fn());

vi.mock("@/store/BoardContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/store/BoardContext")>();
  return {
    ...actual,
    useBoardActions: () => ({ setCardAssign }),
  };
});

const MEMBERS = [
  {
    userId: "u-me",
    displayName: "Me",
    email: "me@example.com",
    role: "ADMIN" as const,
    expiresAt: null,
    avatarColor: null,
    avatarPath: null,
  },
  {
    userId: "u-boris",
    displayName: "Boris",
    email: "boris@example.com",
    role: "MEMBER" as const,
    expiresAt: null,
    avatarColor: null,
    avatarPath: null,
  },
];

const baseCard: Card = {
  id: "c-1",
  title: "Unassigned card",
  labelIds: [],
  createdAt: 1,
  updatedAt: 1,
};

function renderCard({
  card = baseCard,
  labels = [],
  canAssign = true,
  readOnly = false,
  compact = false,
  onClick,
  onTouchDragStart,
  live,
}: {
  card?: Card;
  labels?: Label[];
  canAssign?: boolean;
  readOnly?: boolean;
  compact?: boolean;
  onClick?: (cardId: string) => void;
  onTouchDragStart?: (event: React.TouchEvent<HTMLElement>) => void;
  live?: BoardLive;
} = {}) {
  live ??= createBoardLive();
  live.members.set("b-1", MEMBERS);
  return render(
    <I18nProvider>
      <TooltipProvider delayDuration={0}>
        <BoardLiveProvider live={live}>
          <CardItem
            card={card}
            labels={labels}
            boardId="b-1"
            canAssign={canAssign}
            readOnly={readOnly}
            compact={compact}
            onClick={onClick}
            onTouchDragStart={onTouchDragStart}
          />
        </BoardLiveProvider>
      </TooltipProvider>
    </I18nProvider>,
  );
}

function DndCardHarness({ onDragStart }: { onDragStart: () => void }) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
  );
  return (
    <DndContext sensors={sensors} onDragStart={onDragStart}>
      <SortableContext items={[baseCard.id]}>
        <SortableCard
          card={baseCard}
          labels={[]}
          boardId="b-1"
          canAssign
          onCardClick={() => {}}
        />
      </SortableContext>
    </DndContext>
  );
}

function renderDndCard() {
  const onDragStart = vi.fn();
  const live = createBoardLive();
  live.members.set("b-1", MEMBERS);
  render(
    <I18nProvider>
      <TooltipProvider delayDuration={0}>
        <BoardLiveProvider live={live}>
          <DndCardHarness onDragStart={onDragStart} />
        </BoardLiveProvider>
      </TooltipProvider>
    </I18nProvider>,
  );
  return onDragStart;
}

function mouseDrag(target: Element) {
  fireEvent.mouseDown(target, {
    button: 0,
    buttons: 1,
    clientX: 100,
    clientY: 100,
  });
  fireEvent.mouseMove(document, {
    buttons: 1,
    clientX: 120,
    clientY: 120,
  });
}

function emptyAvatar(): HTMLElement {
  return screen.getByTestId("card-empty-assignee");
}

beforeEach(() => {
  setCardAssign.mockReset();
});

describe("empty assignee avatar (JC-025)", () => {
  it("renders a labelled empty avatar on an unassigned card", () => {
    renderCard();

    const button = emptyAvatar();
    const circle = within(button).getByTestId("card-empty-assignee-circle");
    expect(button).toHaveAccessibleName("Assignee: None");
    // 44px touch target on mobile/tablet plus the 44px pseudo hit area on
    // the 24px desktop trigger.
    expect(button).toHaveClass("max-lg:size-11");
    expect(button.className).toContain("after:-inset-2.5");
    expect(circle).toHaveClass(
      "size-6",
      "border-dashed",
      "group-focus-visible/empty-assignee:ring-2",
    );
  });

  it("keeps the empty avatar in the compact meta row", () => {
    renderCard({ compact: true });

    expect(screen.getByTestId("card-compact-meta")).toContainElement(
      emptyAvatar(),
    );
  });

  it("keeps the labels row clear of the 44px empty avatar", () => {
    // jsdom has no layout; the geometry contract is the reserved right lane
    // plus a 44px-only hit box at <=lg (the pseudo hit area is disabled).
    const labels: Label[] = [
      { id: "l-1", name: "Design", color: "blue" },
      { id: "l-2", name: "Backend", color: "green" },
      { id: "l-3", name: "Urgent", color: "red" },
    ];
    renderCard({ labels });

    const labelRow = screen.getByTestId("card-labels");
    expect(labelRow.classList.contains("pr-12")).toBe(true);
    expect(labelRow.classList.contains("lg:pr-9")).toBe(true);
    expect(labelRow.classList.contains("flex-nowrap")).toBe(true);
    expect(emptyAvatar().classList.contains("max-lg:after:hidden")).toBe(true);
    expect(emptyAvatar().classList.contains("max-lg:-translate-y-px")).toBe(
      true,
    );
  });

  it("keeps four medium labels on one ellipsizing row", () => {
    // 390px full density: pr-12 leaves ~196px. Four chips must shrink and
    // ellipsize on the single visible row, never wrap into the clipped line.
    const labels: Label[] = [
      { id: "l-1", name: "Design", color: "blue" },
      { id: "l-2", name: "Backend", color: "green" },
      { id: "l-3", name: "Urgent", color: "red" },
      { id: "l-4", name: "Docs", color: "amber" },
    ];
    renderCard({ labels });

    const labelRow = screen.getByTestId("card-labels");
    expect(labelRow.children).toHaveLength(4);
    expect(labelRow.classList.contains("flex-nowrap")).toBe(true);
    expect(labelRow.classList.contains("flex-wrap")).toBe(false);
    for (const chip of labelRow.children) {
      expect(chip.querySelector(".truncate")).not.toBeNull();
    }
  });

  it("shows the localized tooltip", async () => {
    renderCard();
    const user = userEvent.setup();
    const button = emptyAvatar();

    await user.hover(button.parentElement as HTMLElement);

    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Assignee: None",
    );
  });

  it("is absent without assignment rights or on a read-only board", () => {
    const first = renderCard({ canAssign: false });
    expect(screen.queryByTestId("card-empty-assignee")).toBeNull();
    first.unmount();

    renderCard({ canAssign: true, readOnly: true });
    expect(screen.queryByTestId("card-empty-assignee")).toBeNull();
  });

  it("opens the shared picker without opening the card dialog", async () => {
    const onClick = vi.fn();
    renderCard({ onClick });

    fireEvent.click(emptyAvatar());

    expect(await screen.findByTestId("card-assignee-input")).toBeVisible();
    expect(screen.getByTestId("card-assignee-option-u-me")).toBeVisible();
    expect(onClick).not.toHaveBeenCalled();
  });

  it("closes on the first outside click and lets that click through", async () => {
    const onClick = vi.fn();
    renderCard({ onClick });
    const user = userEvent.setup();

    await user.click(emptyAvatar());
    const input = await screen.findByTestId("card-assignee-input");
    expect(input).toBeVisible();

    // Pointerdown inside the portaled content must not leave Radix's
    // "pointer inside" flag set for the next gesture.
    await user.click(input);
    expect(input).toHaveFocus();

    await user.click(screen.getByTestId("card-title"));

    await waitFor(() =>
      expect(screen.queryByTestId("card-assignee-input")).toBeNull(),
    );
    // Radix must not swallow the gesture that dismissed the popover.
    expect(onClick).toHaveBeenCalledExactlyOnceWith("c-1");
  });

  it("does not open the card when searching or picking a person", async () => {
    const onClick = vi.fn();
    renderCard({ onClick });

    fireEvent.click(emptyAvatar());
    const input = await screen.findByTestId("card-assignee-input");
    fireEvent.change(input, { target: { value: "bor" } });
    fireEvent.click(screen.getByTestId("card-assignee-option-u-boris"));

    expect(setCardAssign).toHaveBeenCalledWith("c-1", "u-boris");
    expect(onClick).not.toHaveBeenCalled();
  });

  it("replaces the placeholder with the assigned avatar after the optimistic update", async () => {
    const onClick = vi.fn();

    function Harness() {
      const [card, setCard] = useState<Card>(baseCard);
      setCardAssign.mockImplementation(
        (_cardId: string, assigneeId: string | null) => {
          setCard((previous) => ({
            ...previous,
            ...(assigneeId === null
              ? { assigneeId: undefined }
              : { assigneeId }),
          }));
        },
      );
      return (
        <CardItem
          card={card}
          labels={[]}
          boardId="b-1"
          canAssign
          onClick={onClick}
        />
      );
    }

    const live = createBoardLive();
    live.members.set("b-1", MEMBERS);
    render(
      <I18nProvider>
        <TooltipProvider delayDuration={0}>
          <BoardLiveProvider live={live}>
            <Harness />
          </BoardLiveProvider>
        </TooltipProvider>
      </I18nProvider>,
    );

    fireEvent.click(emptyAvatar());
    fireEvent.click(await screen.findByTestId("card-assignee-option-u-me"));

    expect(setCardAssign).toHaveBeenCalledWith("c-1", "u-me");
    await waitFor(() =>
      expect(screen.queryByTestId("card-empty-assignee")).toBeNull(),
    );
    expect(screen.getByTestId("card-assignee")).toBeVisible();
    expect(screen.getByTestId("card-assignee")).toHaveAccessibleName(
      "Assigned to Me M",
    );
    expect(onClick).not.toHaveBeenCalled();
  });

  it.each([
    ["Enter", "{Enter}"],
    ["Space", " "],
  ])("opens the picker from the keyboard with %s", async (_name, key) => {
    renderCard();
    const user = userEvent.setup();
    act(() => emptyAvatar().focus());

    await user.keyboard(key);

    expect(await screen.findByTestId("card-assignee-input")).toBeVisible();
  });
});

describe("empty assignee avatar drag isolation (JC-025)", () => {
  it("does not start a card drag from the avatar trigger", () => {
    const onDragStart = renderDndCard();

    mouseDrag(emptyAvatar());

    expect(onDragStart).not.toHaveBeenCalled();
  });

  it("does not start a card drag from the portaled picker content", async () => {
    const onDragStart = renderDndCard();
    fireEvent.click(emptyAvatar());
    const input = await screen.findByTestId("card-assignee-input");

    mouseDrag(input);

    expect(onDragStart).not.toHaveBeenCalled();
  });

  it("stops touchstart on non-control picker content before the card handler", async () => {
    const onTouchDragStart = vi.fn();
    renderCard({ onTouchDragStart });
    fireEvent.click(emptyAvatar());
    const input = await screen.findByTestId("card-assignee-input");
    const content = input.closest('[role="dialog"]') as HTMLElement;
    const header = content.firstElementChild as HTMLElement;

    fireEvent.touchStart(header, {
      touches: [{ clientX: 100, clientY: 100, identifier: 1 }],
    });

    expect(onTouchDragStart).not.toHaveBeenCalled();
  });

  // The control runs last: a completed drag leaves dnd-kit's global click
  // guard in place for the next gesture, which would mask the assertions.
  it("control: the same gesture on the card face does start a drag", async () => {
    const onDragStart = renderDndCard();

    mouseDrag(screen.getByTestId("card-title"));

    await waitFor(() => expect(onDragStart).toHaveBeenCalledTimes(1));
    fireEvent.mouseUp(document);
  });
});
