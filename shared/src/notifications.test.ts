import { describe, expect, it } from "vitest";

import {
  ATTENTION_NOTIFICATION_TYPES,
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CATEGORY_BY_TYPE,
  NOTIFICATION_CATEGORY_FILTERS,
  NOTIFICATION_TYPES_BY_CATEGORY,
  isNotificationCategoryFilter,
  notificationCategory,
  notificationFilterCategory,
  type AttentionNotificationReadAllRequest,
  type AttentionNotificationType,
  type NotificationCategory,
} from "./api";

/**
 * Independent expectation table. Listing every wire type individually makes
 * the test fail when a new type lands without a deliberate category choice,
 * even if the derived map and the types list were changed together.
 */
const EXPECTED_CATEGORY: Record<
  AttentionNotificationType,
  NotificationCategory
> = {
  "approval.requested": "approval",
  "approval.decided": "approval",
  "approval.cancelled": "approval",
  "approval.consumed": "approval",
  "approval.expired": "approval",
  "agent.blocked": "approval",
  "agent.needs_human": "approval",
  "comment.mention": "mention",
  "card.assigned": "system",
  "claim.expired": "system",
  "quota.exceeded": "system",
  "token.revoked": "system",
};

describe("attention notification categories (INBOX-01)", () => {
  it("covers every AttentionNotificationType exactly once", () => {
    expect(Object.keys(NOTIFICATION_CATEGORY_BY_TYPE).sort()).toEqual(
      [...ATTENTION_NOTIFICATION_TYPES].sort(),
    );
    expect(NOTIFICATION_CATEGORY_BY_TYPE).toEqual(EXPECTED_CATEGORY);
  });

  it("assigns each type the intended category", () => {
    for (const type of ATTENTION_NOTIFICATION_TYPES) {
      expect(notificationCategory(type)).toBe(EXPECTED_CATEGORY[type]);
    }
  });

  it("uses only the documented categories", () => {
    const used = new Set(Object.values(NOTIFICATION_CATEGORY_BY_TYPE));
    expect([...used].sort()).toEqual([...NOTIFICATION_CATEGORIES].sort());
  });

  it("falls back to system for an unknown persisted type", () => {
    expect(notificationCategory("legacy.unknown")).toBe("system");
    expect(notificationCategory("")).toBe("system");
  });

  it.each([
    "constructor",
    "toString",
    "__proto__",
    "hasOwnProperty",
    "valueOf",
  ])("does not return an inherited property for %s", (type) => {
    expect(notificationCategory(type)).toBe("system");
  });

  it("groups every type under exactly one category", () => {
    const seen: AttentionNotificationType[] = [];
    for (const category of NOTIFICATION_CATEGORIES) {
      for (const type of NOTIFICATION_TYPES_BY_CATEGORY[category]) {
        expect(NOTIFICATION_CATEGORY_BY_TYPE[type]).toBe(category);
        seen.push(type);
      }
    }
    expect(seen.sort()).toEqual([...ATTENTION_NOTIFICATION_TYPES].sort());
    expect(new Set(seen).size).toBe(ATTENTION_NOTIFICATION_TYPES.length);
  });

  it("keeps the expected category membership", () => {
    expect(NOTIFICATION_TYPES_BY_CATEGORY.mention).toEqual(["comment.mention"]);
    expect(NOTIFICATION_TYPES_BY_CATEGORY.approval).toEqual([
      "approval.requested",
      "approval.decided",
      "approval.cancelled",
      "approval.consumed",
      "approval.expired",
      "agent.blocked",
      "agent.needs_human",
    ]);
    expect(NOTIFICATION_TYPES_BY_CATEGORY.system).toEqual([
      "card.assigned",
      "claim.expired",
      "quota.exceeded",
      "token.revoked",
    ]);
  });

  it("accepts only the documented query filters", () => {
    expect(NOTIFICATION_CATEGORY_FILTERS).toEqual([
      "all",
      "mentions",
      "approvals",
      "system",
    ]);
    for (const value of NOTIFICATION_CATEGORY_FILTERS) {
      expect(isNotificationCategoryFilter(value)).toBe(true);
    }
    for (const value of [
      "",
      "mention",
      "approval",
      "approvals,system",
      "Mentions",
      "ALL",
      "bogus",
    ]) {
      expect(isNotificationCategoryFilter(value)).toBe(false);
    }
  });

  it("maps query filters to DTO categories", () => {
    expect(notificationFilterCategory("all")).toBeNull();
    expect(notificationFilterCategory("mentions")).toBe("mention");
    expect(notificationFilterCategory("approvals")).toBe("approval");
    expect(notificationFilterCategory("system")).toBe("system");
  });

  it("reuses the list filters for the read-all body", () => {
    const request: AttentionNotificationReadAllRequest = {
      boardId: "board-1",
      category: "approvals",
    };
    expect(request.category).toBeDefined();
    expect(isNotificationCategoryFilter(request.category!)).toBe(true);
  });
});
