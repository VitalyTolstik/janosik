import { beforeEach, describe, expect, it } from "vitest";

import type { AttentionNotificationDto } from "@janosik/shared";

import { defaultI18n, ensureLocale, type MessageKey } from "@/i18n/i18n";
import { localizedNotificationCopy } from "@/utils/notification-copy";

const NOW = 1_700_000_000_000;

function item(
  type: AttentionNotificationDto["type"],
  patch: Partial<AttentionNotificationDto> = {},
): AttentionNotificationDto {
  return {
    id: `n-${type}`,
    type,
    category:
      type === "comment.mention"
        ? "mention"
        : type.startsWith("approval") || type.startsWith("agent")
          ? "approval"
          : "system",
    boardId: "b-1",
    cardId: null,
    cardState: null,
    boardArchived: false,
    title: "Stored English title",
    body: "Stored English body",
    data: null,
    readAt: null,
    createdAt: NOW,
    ...patch,
  };
}

function translator(lang: "en" | "ru") {
  const fixed = defaultI18n.getFixedT(lang);
  return (key: MessageKey, params?: Record<string, string | number>) =>
    fixed(key, params);
}

describe("localizedNotificationCopy", () => {
  beforeEach(async () => {
    await ensureLocale("en");
    await ensureLocale("ru");
  });

  const TYPES = [
    "agent.blocked",
    "agent.needs_human",
    "claim.expired",
    "approval.requested",
    "approval.decided",
    "approval.cancelled",
    "approval.consumed",
    "approval.expired",
    "card.assigned",
    "quota.exceeded",
    "token.revoked",
  ] as const;

  it.each(TYPES)(
    "localizes %s in RU and never leaks the stored English",
    (type) => {
      const copy = localizedNotificationCopy(
        item(type, { data: { agentName: "Atlas", tokenName: "deploy-key" } }),
        translator("ru"),
      );
      expect(copy.title).not.toBe("Stored English title");
      expect(copy.body).not.toBe("Stored English body");
      expect(copy.title).toMatch(/[А-Яа-яЁё]/);
      expect(copy.body).toMatch(/[А-Яа-яЁё]/);
    },
  );

  it.each(TYPES)(
    "localizes %s in EN and never leaks the stored Russian",
    (type) => {
      const copy = localizedNotificationCopy(
        item(type, {
          title: "Сохранённый русский заголовок",
          body: "Сохранённый русский текст",
          data: { agentName: "Atlas", tokenName: "deploy-key" },
        }),
        translator("en"),
      );
      expect(copy.title).not.toBe("Сохранённый русский заголовок");
      expect(copy.body).not.toBe("Сохранённый русский текст");
      expect(copy.title).toMatch(/[A-Za-z]/);
      expect(copy.body).toMatch(/[A-Za-z]/);
    },
  );

  it("uses data fields for names, decisions, counts and limits", () => {
    expect(
      localizedNotificationCopy(
        item("agent.blocked", { data: { agentName: "Atlas" } }),
        translator("en"),
      ).body,
    ).toContain("Atlas");
    expect(
      localizedNotificationCopy(
        item("card.assigned", {
          data: { actorName: "Anna", cardIds: ["c-1", "c-2"] },
        }),
        translator("en"),
      ).body,
    ).toContain("Anna");
    expect(
      localizedNotificationCopy(
        item("approval.decided", { data: { decision: "rejected" } }),
        translator("en"),
      ).body,
    ).toBe("Your approval request was rejected.");
    expect(
      localizedNotificationCopy(
        item("quota.exceeded", {
          data: { resource: "plan", limit: 3, current: 4 },
        }),
        translator("ru"),
      ).title,
    ).toBe("Лимит плана достигнут");
  });

  it("falls back to stored copy for unknown types and rich mentions", () => {
    const unknown = {
      ...item("comment.mention"),
      type: "legacy.unknown" as AttentionNotificationDto["type"],
      title: "Legacy title",
      body: "Legacy body",
    };
    expect(localizedNotificationCopy(unknown, translator("ru"))).toEqual({
      title: "Legacy title",
      body: "Legacy body",
    });
    expect(
      localizedNotificationCopy(
        item("comment.mention", {
          data: {
            actorName: "Anna",
            excerpt: "Stored excerpt stays as written",
          },
        }),
        translator("ru"),
      ),
    ).toEqual({
      title: "Stored English title",
      body: "Stored English body",
    });
  });

  it("localizes the framing title of a legacy mention", () => {
    expect(
      localizedNotificationCopy(
        item("comment.mention", {
          title: "You were mentioned",
          data: { authorName: "Alice", cardId: "c-1" },
        }),
        translator("ru"),
      ),
    ).toEqual({
      title: "Alice упомянул(а) вас",
      body: "Stored English body",
    });
  });
});
