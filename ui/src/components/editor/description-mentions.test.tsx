import {
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardMemberDto } from "@janosik/shared";
import { mentionMarkdown } from "@janosik/shared";

import { UserProfileProvider } from "@/components/board/UserProfileDialog";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { BoardLiveProvider, createBoardLive } from "@/store/board-live";
import { DescriptionEditor } from "./DescriptionEditor";

// jsdom doesn't implement Range.getBoundingClientRect/ClientRects — Lexical
// needs them when it renders the read-only MDX tree.
if (typeof Range !== "undefined") {
  const zeroRect = (): DOMRect =>
    ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
    }) as DOMRect;
  Range.prototype.getBoundingClientRect ??= zeroRect;
  Range.prototype.getClientRects ??= () =>
    ({ length: 0, item: () => null }) as unknown as DOMRectList;
}

const ALICE: BoardMemberDto = {
  userId: "user-alice",
  displayName: "Alice",
  email: "alice@example.com",
  role: "MEMBER",
  expiresAt: null,
  avatarColor: null,
  avatarPath: null,
};

function tree(children: React.ReactNode, members: BoardMemberDto[] = [ALICE]) {
  const live = createBoardLive();
  live.members.set("board-1", members);
  return (
    <I18nProvider>
      <ToastProvider>
        <TooltipProvider>
          <BoardLiveProvider live={live}>
            <UserProfileProvider boardId="board-1">
              {children}
            </UserProfileProvider>
          </BoardLiveProvider>
        </TooltipProvider>
      </ToastProvider>
    </I18nProvider>
  );
}

function renderDescription(markdown: string) {
  render(
    tree(
      <DescriptionEditor
        value={markdown}
        onChange={() => {}}
        placeholder=""
        readOnly
      />,
    ),
  );
}

async function mentionAnchor(href: string): Promise<HTMLAnchorElement> {
  return waitFor(() => {
    const anchor = document.querySelector<HTMLAnchorElement>(
      `.janosik-md-content a[href="${href}"]`,
    );
    expect(anchor).not.toBeNull();
    return anchor!;
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("description mentions (INBOX-07)", () => {
  it("opens the member profile instead of navigating to the mention href", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    renderDescription(`Ping ${mentionMarkdown("Alice", "user-alice")}`);

    const anchor = await mentionAnchor(
      "https://janosik.invalid/mention/user-alice",
    );
    const event = createEvent.click(anchor);
    fireEvent(anchor, event);

    expect(event.defaultPrevented).toBe(true);
    expect(await screen.findByTestId("user-profile-dialog")).toBeVisible();
    expect(screen.getByTestId("user-profile-name")).toHaveTextContent("Alice");
    // A description mention is a profile link only: no notification/API call.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("never navigates for an unknown pasted mention", async () => {
    renderDescription(
      "Ping [@Ghost](https://janosik.invalid/mention/ghost-user) and @Ghost.",
    );

    const anchor = await mentionAnchor(
      "https://janosik.invalid/mention/ghost-user",
    );
    const event = createEvent.click(anchor);
    fireEvent(anchor, event);

    expect(event.defaultPrevented).toBe(true);
    expect(await screen.findByTestId("user-profile-dialog")).toBeVisible();
    expect(screen.getByTestId("user-profile-name")).toHaveTextContent(
      "Profile",
    );
  });

  it("swallows malformed mention URLs and their middle-click", async () => {
    renderDescription("[@Ann](https://janosik.invalid/mention/u1?next=evil)");

    const anchor = await mentionAnchor(
      "https://janosik.invalid/mention/u1?next=evil",
    );
    const click = createEvent.click(anchor);
    fireEvent(anchor, click);
    expect(click.defaultPrevented).toBe(true);
    expect(screen.queryByTestId("user-profile-dialog")).toBeNull();

    const middle = new MouseEvent("auxclick", {
      bubbles: true,
      button: 1,
      cancelable: true,
    });
    fireEvent(anchor, middle);
    expect(middle.defaultPrevented).toBe(true);
  });

  it("keeps external links and Ctrl/Cmd-click behaviour intact", async () => {
    renderDescription(
      `[Docs](https://example.com/docs) and ${mentionMarkdown(
        "Alice",
        "user-alice",
      )}`,
    );

    const external = await mentionAnchor("https://example.com/docs");
    const reachedTarget = vi.fn((event: MouseEvent) => event.preventDefault());
    external.addEventListener("click", reachedTarget);
    fireEvent.click(external);
    // The external anchor kept its normal click path (jsdom has no browser
    // navigation, so the listener cancels it explicitly after capture).
    expect(reachedTarget).toHaveBeenCalledTimes(1);

    const ctrlExternal = createEvent.click(external, { ctrlKey: true });
    fireEvent(external, ctrlExternal);
    expect(reachedTarget).toHaveBeenCalledTimes(2);

    const externalMiddle = new MouseEvent("auxclick", {
      bubbles: true,
      button: 1,
      cancelable: true,
    });
    fireEvent(external, externalMiddle);
    expect(externalMiddle.defaultPrevented).toBe(false);

    const mention = await mentionAnchor(
      "https://janosik.invalid/mention/user-alice",
    );
    const ctrlClick = createEvent.click(mention, { ctrlKey: true });
    fireEvent(mention, ctrlClick);
    // A modified mention click still resolves to the profile in-app and never
    // opens the reserved `.invalid` URL in a new tab.
    expect(ctrlClick.defaultPrevented).toBe(true);
    expect(await screen.findByTestId("user-profile-dialog")).toBeVisible();
  });
});
