import { describe, expect, it } from "vitest";

import {
  mentionExcerptSegments,
  mentionNotificationView,
  viewerMentionLabels,
} from "./mention-notification";

describe("mentionNotificationView (INBOX-06)", () => {
  it("reads the structured snapshot written for a new mention row", () => {
    expect(
      mentionNotificationView({
        cardId: "c-1",
        commentId: "cm-1",
        actorId: "u-1",
        actorName: "Anna Meyer",
        boardTitle: "Website Redesign",
        cardTitle: "Checkout flow copy",
        excerpt: "Could you check the empty state, @Mira?",
      }),
    ).toEqual({
      actorName: "Anna Meyer",
      boardTitle: "Website Redesign",
      cardTitle: "Checkout flow copy",
      excerpt: "Could you check the empty state, @Mira?",
    });
  });

  it("trims every snapshot string field", () => {
    expect(
      mentionNotificationView({
        actorName: "  Anna Meyer  ",
        boardTitle: "  Website Redesign ",
        cardTitle: "\tCheckout flow copy\n",
        excerpt: "  Could you check this, @Mira?  ",
      }),
    ).toEqual({
      actorName: "Anna Meyer",
      boardTitle: "Website Redesign",
      cardTitle: "Checkout flow copy",
      excerpt: "Could you check this, @Mira?",
    });
  });

  it("uses the legacy authorName alias when actorName is absent", () => {
    expect(
      mentionNotificationView({
        cardId: "c-1",
        commentId: "cm-1",
        authorName: "Alice",
        boardTitle: "Launch",
        cardTitle: "Ship it",
        excerpt: "Ping @Bob",
      })?.actorName,
    ).toBe("Alice");
  });

  it("returns null for a legacy row so the stored title/body can be used", () => {
    expect(
      mentionNotificationView({
        cardId: "c-1",
        commentId: "cm-1",
        authorId: "u-1",
        authorName: "Alice",
      }),
    ).toBeNull();
    expect(mentionNotificationView(null)).toBeNull();
  });

  it("treats a partial snapshot as legacy", () => {
    expect(
      mentionNotificationView({
        actorName: "Alice",
        cardTitle: "Ship it",
      }),
    ).toBeNull();
  });
});

describe("viewerMentionLabels", () => {
  it("includes the display name, email and email local part", () => {
    expect(
      viewerMentionLabels({
        displayName: " Anna Meyer ",
        email: "anna.meyer@example.com",
      }),
    ).toEqual(["Anna Meyer", "anna.meyer@example.com", "anna.meyer"]);
  });

  it("includes the composer-sanitized label for a bracketed display name", () => {
    expect(
      viewerMentionLabels({
        displayName: "Alice [QA]",
        email: "alice@example.com",
      }),
    ).toEqual(["Alice [QA]", "Alice QA", "alice@example.com", "alice"]);
  });

  it("collapses double spaces to the label the composer writes", () => {
    expect(
      mentionExcerptSegments("Ping @Alice Smith and @Bob", [
        ...viewerMentionLabels({
          displayName: "Alice  Smith",
          email: "alice@example.com",
        }),
      ]),
    ).toEqual([
      { text: "Ping ", you: false },
      { text: "", you: true },
      { text: " and @Bob", you: false },
    ]);
  });

  it("uses the email local part when the display name is missing", () => {
    expect(
      viewerMentionLabels({ displayName: null, email: "bot@example.com" }),
    ).toEqual(["bot@example.com", "bot"]);
    expect(viewerMentionLabels(null)).toEqual([]);
  });
});

describe("mentionExcerptSegments", () => {
  it("marks the viewer's mention without touching the rest of the excerpt", () => {
    expect(
      mentionExcerptSegments(
        "Could you check this, @Anna Meyer? Ask @Bob too.",
        ["Anna Meyer"],
      ),
    ).toEqual([
      { text: "Could you check this, ", you: false },
      { text: "", you: true },
      { text: "? Ask @Bob too.", you: false },
    ]);
  });

  it("matches the email local part as a picker label", () => {
    expect(
      mentionExcerptSegments(
        "Ping @anna.meyer and @alice",
        viewerMentionLabels({
          displayName: null,
          email: "anna.meyer@example.com",
        }),
      ),
    ).toEqual([
      { text: "Ping ", you: false },
      { text: "", you: true },
      { text: " and @alice", you: false },
    ]);
  });

  it("does not match a longer label or an email address", () => {
    expect(mentionExcerptSegments("Ping @Ann and @Annabel", ["Ann"])).toEqual([
      { text: "Ping ", you: false },
      { text: "", you: true },
      { text: " and @Annabel", you: false },
    ]);
    expect(mentionExcerptSegments("Mail me at a@ann.example", ["ann"])).toEqual(
      [{ text: "Mail me at a@ann.example", you: false }],
    );
  });

  it("returns plain text when there is no viewer label", () => {
    expect(mentionExcerptSegments("Ping @Bob", [])).toEqual([
      { text: "Ping @Bob", you: false },
    ]);
    expect(mentionExcerptSegments("", ["Anna"])).toEqual([]);
  });
});
