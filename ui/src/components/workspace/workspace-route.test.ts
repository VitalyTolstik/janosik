import { describe, expect, it } from "vitest";

import {
  boardWorkspaceParams,
  canRouteBack,
  clearBoardScreen,
  clearCardScreen,
  readWorkspaceRoute,
} from "./workspace-route";

function read(path: string) {
  const url = new URL(path, "https://janosik.example");
  return readWorkspaceRoute(url);
}

describe("workspace URLs", () => {
  it.each([
    ["/inbox", { kind: "inbox" }],
    ["/inbox?tab=invitations", { kind: "inbox" }],
    ["/agents/signed%20token", { kind: "agent", id: "signed token" }],
    [
      "/agents?board=ops&approval=a",
      { kind: "agents", detail: { param: "approval", id: "a" } },
    ],
    [
      "/agents?board=ops&section=sessions&session=s",
      { kind: "agents", detail: { param: "session", id: "s" } },
    ],
    [
      "/agents?board=ops&section=runs&run=r&session=filter",
      { kind: "agents", detail: { param: "run", id: "r" } },
    ],
    [
      "/agents?board=ops&section=runs&session=filter",
      { kind: "agents", detail: null },
    ],
    ["/board/core?agents=inbox", { kind: "board-agents", tab: "inbox" }],
    ["/board/core?agents=live", { kind: "board-agents", tab: "live" }],
    ["/board/core?agents=runs", { kind: "board-agents", tab: "runs" }],
    ["/board/core?agents=live&card=c", { kind: "board-agents", tab: "live" }],
    ["/board/core?card=c&comment=m", { kind: "card", id: "c" }],
    [
      "/board/core?card=c&comment=m&attachment=a",
      { kind: "attachment", card: "c", id: "a" },
    ],
    [
      "/board/core?card=c&commentHistory=m",
      { kind: "comment-history", card: "c", id: "m" },
    ],
    [
      "/board/core?card=c&commentHistory=m&attachment=a",
      { kind: "comment-history", card: "c", id: "m" },
    ],
    ["/board/core?epic=e&card=c", { kind: "card", id: "c" }],
    ["/board/core?epic=e", { kind: "epic", id: "e" }],
    ["/board/core?epics=1", { kind: "epic-list" }],
    ["/board/core?epics=1&create=1", { kind: "epic-create" }],
    ["/board/core?epics=1&epic=e", { kind: "epic", id: "e" }],
    ["/board/core?comment=m", null],
    ["/board/core?archived=1&f.q=red&card=c", { kind: "card", id: "c" }],
    [
      "/inbox?account=preferences",
      { kind: "account", section: "preferences", view: null, tokenId: null },
    ],
    [
      "/inbox?tab=invitations&account=preferences",
      { kind: "account", section: "preferences", view: null, tokenId: null },
    ],
    ["/inbox?tab=mentions&unread=1", { kind: "inbox" }],
    ["/inbox?card=c", { kind: "inbox" }],
    [
      "/agents?approval=a&scope=all&board=ops",
      {
        kind: "agents",
        detail: { param: "approval", id: "a" },
      },
    ],
    ["/agents?token=t&section=sessions", { kind: "agents", detail: null }],
    [
      "/board/core?account=tokens",
      { kind: "account", section: "tokens", view: null, tokenId: null },
    ],
    [
      "/board/core?account=tokens&accountView=token-create",
      {
        kind: "account",
        section: "tokens",
        view: "token-create",
        tokenId: null,
      },
    ],
    [
      "/board/core?account=tokens&accountView=token-edit&token=t1",
      {
        kind: "account",
        section: "tokens",
        view: "token-edit",
        tokenId: "t1",
      },
    ],
    [
      "/board/core?account=profile&accountView=nonsense",
      { kind: "account", section: "profile", view: null, tokenId: null },
    ],
    // The account param is a full panel takeover: it wins over a card, an epic
    // or the board agents tab behind it (opening the account from the header
    // must never lose to a stale deep link).
    [
      "/board/core?card=c&account=profile",
      { kind: "account", section: "profile", view: null, tokenId: null },
    ],
    [
      "/board/core?account=profile&epic=e",
      { kind: "account", section: "profile", view: null, tokenId: null },
    ],
    [
      "/board/core?account=tokens&agents=live",
      { kind: "account", section: "tokens", view: null, tokenId: null },
    ],
    ["/board/core", null],
    ["/", null],
    ["/s/shared?card=c", null],
    ["/admin?account=tokens", null],
  ])("interprets %s as a single screen", (path, screen) => {
    expect(read(path as string).screen).toEqual(screen);
  });

  it("allows Back to the screen it came from, including a clean cross-board location", () => {
    const at = (path: string) => new URL(path, "https://janosik.example");
    expect(canRouteBack(at("/inbox"), at("/board/core?card=c"))).toBe(true);
    expect(canRouteBack(at("/board/a"), at("/board/b?card=c"))).toBe(true);
    expect(canRouteBack(at("/board/a?card=x"), at("/board/b?card=y"))).toBe(
      true,
    );
    expect(canRouteBack(at("/board/a?card=x"), at("/board/a?epic=e"))).toBe(
      true,
    );
    expect(canRouteBack(at("/board/a?epics=1"), at("/board/a?epic=e"))).toBe(
      true,
    );
    expect(
      canRouteBack(at("/board/a?epic=e&card=x"), at("/board/a?epic=e")),
    ).toBe(true);
    // Opening a card on the same board must not show a redundant Back button.
    expect(canRouteBack(at("/board/a"), at("/board/a?card=c"))).toBe(false);
    expect(canRouteBack(at("/board/a?card=c"), at("/board/a?card=c"))).toBe(
      false,
    );
  });

  it("keeps the board's filter and archive opt-in separate from panel navigation", () => {
    const { params } = read(
      "/agents?workspaceBoard=core&board=other&approval=x&f.q=red&archived=1",
    );
    expect(boardWorkspaceParams(params).toString()).toBe("f.q=red&archived=1");
    const board = read(
      "/board/core?card=c&comment=x&commentHistory=x&f.q=red&archived=1",
    );
    expect(clearBoardScreen(board.params).toString()).toBe(
      "f.q=red&archived=1",
    );
    expect(
      clearCardScreen(
        read("/board/core?epic=e&card=c&comment=x&commentHistory=x&f.q=red")
          .params,
      ).toString(),
    ).toBe("epic=e&f.q=red");
    const create = read("/board/core?epics=1&create=1&f.q=red");
    expect(clearBoardScreen(create.params).toString()).toBe("f.q=red");
    // RP-08: closing the account panel also drops its nested-view params.
    const account = read(
      "/board/core?account=tokens&accountView=token-edit&token=t1&f.q=red",
    );
    expect(clearBoardScreen(account.params).toString()).toBe("f.q=red");
  });
});
