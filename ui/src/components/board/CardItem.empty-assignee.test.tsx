import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CardItem } from "@/components/board/CardItem";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import {
  BoardLiveProvider,
  createBoardLive,
  type BoardLive,
} from "@/store/board-live";
import type { Card } from "@janosik/shared";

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
  canAssign = true,
  readOnly = false,
  onClick,
  live,
}: {
  card?: Card;
  canAssign?: boolean;
  readOnly?: boolean;
  onClick?: (cardId: string) => void;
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
            labels={[]}
            boardId="b-1"
            canAssign={canAssign}
            readOnly={readOnly}
            onClick={onClick}
          />
        </BoardLiveProvider>
      </TooltipProvider>
    </I18nProvider>,
  );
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
    expect(button).toHaveAccessibleName("Assignee: None");
    // 44px touch target on mobile/tablet plus the 44px pseudo hit area on
    // the 24px desktop trigger.
    expect(button.className).toContain("max-lg:h-11");
    expect(button.className).toContain("max-lg:w-11");
    expect(button.className).toContain("after:-inset-2.5");
    expect(button.className).toContain("focus-visible:ring-2");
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
