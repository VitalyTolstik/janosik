import { describe, expect, it } from "vitest";

import en from "@/locales/en/translation.json";
import liteEn from "@/locales/en/lite.json";
import liteRu from "@/locales/ru/lite.json";
import ru from "@/locales/ru/translation.json";
import { LABEL_COLORS } from "@janosik/shared";

/**
 * Catalog coverage for the i18n hardcode findings (H-1, H-4): every key the
 * components now resolve through `t()` must exist in both locales, so a
 * missing translation can't silently fall back to a raw English string.
 */

const CATALOGS: Record<string, Record<string, string>> = { en, ru };

describe("label color names (H-4)", () => {
  it("resolves every picker color in both locales", () => {
    for (const color of LABEL_COLORS) {
      for (const [locale, catalog] of Object.entries(CATALOGS)) {
        expect(
          catalog[`label.color.${color}`],
          `${locale}:label.color.${color}`,
        ).toBeTruthy();
      }
    }
  });
});

describe("common notification labels (H-1)", () => {
  it("resolves the toast aria labels in both locales", () => {
    for (const key of ["common.notifications", "common.dismissNotification"]) {
      for (const [locale, catalog] of Object.entries(CATALOGS)) {
        expect(catalog[key], `${locale}:${key}`).toBeTruthy();
      }
    }
  });
});

describe("JC-125 shared Show more control", () => {
  it("uses one exact label in both locales", () => {
    expect(CATALOGS.en["common.showMore"]).toBe("Show more");
    expect(CATALOGS.ru["common.showMore"]).toBe("Показать больше");
  });
});

describe("JC-025 empty assignee avatar", () => {
  it("localizes the assignee-none trigger in EN and RU", () => {
    expect(CATALOGS.en["card.assignee.none"]).toBe("Assignee: None");
    expect(CATALOGS.ru["card.assignee.none"]).toBe("Исполнитель: Нет");
  });
});

describe("TASK-156 conflict and access announcements", () => {
  it("resolves the title-conflict and deleted-board strings in both locales", () => {
    for (const key of [
      "card.titleConflict",
      "card.descriptionConflict",
      "card.descriptionConflictReload",
      "card.descriptionConflictKeep",
      "board.deleted",
      "dueDate.hoursLabel",
      "dueDate.minutesLabel",
    ]) {
      for (const [locale, catalog] of Object.entries(CATALOGS)) {
        expect(catalog[key], `${locale}:${key}`).toBeTruthy();
      }
    }
  });
});

describe("INBOX-03 inbox panel", () => {
  const keys = Object.keys(en).filter((key) =>
    key.startsWith("notifications.inbox."),
  );

  it("has the inbox catalog in EN and RU", () => {
    expect(keys.length).toBeGreaterThan(30);
    for (const key of keys) {
      for (const [locale, catalog] of Object.entries(CATALOGS)) {
        expect(catalog[key], `${locale}:${key}`).toBeTruthy();
      }
    }
  });

  it("keeps inbox placeholders in sync", () => {
    for (const key of keys) {
      const placeholders = (value: string) =>
        [...value.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();
      expect(placeholders(CATALOGS.en[key]), `en:${key}`).toEqual(
        placeholders(CATALOGS.ru[key]),
      );
    }
  });

  it("uses five full tab labels and one shared empty CTA", () => {
    expect(CATALOGS.en["notifications.inbox.tab.all"]).toBe("All");
    expect(CATALOGS.en["notifications.inbox.tab.mentions"]).toBe("Tags / @");
    expect(CATALOGS.en["notifications.inbox.tab.invitations"]).toBe("Access");
    expect(CATALOGS.en["notifications.inbox.tab.approvals"]).toBe("Changes");
    expect(CATALOGS.en["notifications.inbox.tab.system"]).toBe("System");
    expect(CATALOGS.ru["notifications.inbox.tab.all"]).toBe("Все");
    expect(CATALOGS.ru["notifications.inbox.tab.mentions"]).toBe("Теги / @");
    expect(CATALOGS.ru["notifications.inbox.tab.invitations"]).toBe("Доступ");
    expect(CATALOGS.ru["notifications.inbox.tab.approvals"]).toBe("Правки");
    expect(CATALOGS.ru["notifications.inbox.tab.system"]).toBe("Система");
    expect(CATALOGS.en["notifications.inbox.empty.action"]).toBe("Open board");
    expect(CATALOGS.ru["notifications.inbox.empty.action"]).toBe(
      "Открыть доску",
    );
    expect(
      Object.keys(CATALOGS.en).filter((key) =>
        key.startsWith("notifications.inbox.tab."),
      ),
    ).not.toContain("notifications.inbox.tab.allShort");
    expect(CATALOGS.en["notifications.inbox.invitationsNote"]).toBeUndefined();
    expect(CATALOGS.ru["notifications.inbox.invitationsNote"]).toBeUndefined();
  });
});

describe("JC-125 localized system notification copy", () => {
  const keys = Object.keys(en).filter((key) =>
    key.startsWith("notifications.system."),
  );

  it("has every system title/body in both locales", () => {
    expect(keys.length).toBeGreaterThan(30);
    for (const key of keys) {
      for (const [locale, catalog] of Object.entries(CATALOGS)) {
        expect(catalog[key], `${locale}:${key}`).toBeTruthy();
      }
    }
  });

  it("keeps system placeholders in sync", () => {
    for (const key of keys) {
      const placeholders = (value: string) =>
        [...value.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();
      expect(placeholders(CATALOGS.en[key]), `en:${key}`).toEqual(
        placeholders(CATALOGS.ru[key]),
      );
    }
  });
});

describe("INBOX-05 board switcher invitation shortcut", () => {
  const keys = [
    "board.switcher.pendingInvitations",
    "board.switcher.invitationsError",
  ];

  it("has the shortcut catalog in EN and RU", () => {
    for (const key of keys) {
      for (const [locale, catalog] of Object.entries(CATALOGS)) {
        expect(catalog[key], `${locale}:${key}`).toBeTruthy();
      }
    }
  });

  it("keeps the pending count placeholder in sync", () => {
    const key = "board.switcher.pendingInvitations";
    const placeholders = (value: string) =>
      [...value.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();
    expect(placeholders(CATALOGS.en[key]!)).toEqual(
      placeholders(CATALOGS.ru[key]!),
    );
    expect(placeholders(CATALOGS.en[key]!)).toEqual(["count"]);
  });
});

describe("TASK-177.20 saved views", () => {
  const keys = Object.keys(en).filter((key) => key.startsWith("savedViews."));

  function placeholders(value: string): string[] {
    return [...value.matchAll(/\{\{(\w+)\}\}/g)]
      .map((match) => match[1])
      .sort();
  }

  it("has the saved-view catalog in EN and RU", () => {
    expect(keys.length).toBeGreaterThan(20);
    for (const key of keys) {
      for (const [locale, catalog] of Object.entries(CATALOGS)) {
        expect(catalog[key], `${locale}:${key}`).toBeTruthy();
      }
    }
  });

  it("keeps saved-view placeholders in sync", () => {
    for (const key of keys) {
      expect(placeholders(CATALOGS.en[key]), `en:${key}`).toEqual(
        placeholders(CATALOGS.ru[key]),
      );
    }
  });
});

describe("TASK-185.4 comment history", () => {
  const keys = [
    "comment.history.title",
    "comment.history.description",
    "comment.history.subtitle",
    "comment.history.open",
    "comment.history.listLabel",
    "comment.history.loading",
    "comment.history.loadError",
    "comment.history.retry",
    "comment.history.empty",
    "comment.history.showOlder",
    "comment.history.olderError",
    "comment.history.end",
    "comment.history.revision",
    "comment.history.editorUnavailable",
    "comment.history.cause.author_edit",
    "comment.history.cause.attachment_deleted",
    "comment.history.cause.system",
    "comment.history.before",
    "comment.history.after",
    "comment.history.showSnapshot",
    "comment.history.hideSnapshot",
    "comment.history.showSnapshotFor",
    "comment.history.hideSnapshotFor",
    "comment.history.snapshotRegion",
    "comment.history.fullVersion",
    "comment.history.banner.legacy",
    "comment.history.banner.generic",
    "comment.history.stale",
    "comment.history.refresh",
  ] as const;

  function placeholders(value: string): string[] {
    return [...value.matchAll(/\{\{(\w+)\}\}/g)]
      .map((match) => match[1])
      .sort();
  }

  it("has every card history string in EN and RU", () => {
    for (const key of keys) {
      for (const [locale, catalog] of Object.entries(CATALOGS)) {
        expect(catalog[key], `${locale}:${key}`).toBeTruthy();
      }
    }
  });

  it("keeps EN/RU placeholders in sync", () => {
    for (const key of keys) {
      expect(placeholders(en[key]), `en:${key}`).toEqual(placeholders(ru[key]));
    }
  });
});

describe("E4 epic management", () => {
  const keys = Object.keys(en).filter((key) => key.startsWith("epic."));

  function placeholders(value: string): string[] {
    return [...value.matchAll(/\{\{(\w+)\}\}/g)]
      .map((match) => match[1])
      .sort();
  }

  it("has every epic surface string in EN and RU", () => {
    expect(keys.length).toBeGreaterThan(50);
    for (const key of keys) {
      for (const [locale, catalog] of Object.entries(CATALOGS)) {
        expect(catalog[key], `${locale}:${key}`).toBeTruthy();
      }
    }
  });

  it("keeps the epic placeholders in sync", () => {
    for (const key of keys) {
      expect(placeholders(CATALOGS.en[key]), `en:${key}`).toEqual(
        placeholders(CATALOGS.ru[key]),
      );
    }
  });
});

describe("Lite copy for shared surfaces", () => {
  it("overrides existing keys in both languages without adding unknown placeholders", () => {
    const families = (dict: Record<string, string>) =>
      [
        ...new Set(
          Object.keys(dict).map((key) =>
            key.replace(/_(one|few|many|other)$/u, ""),
          ),
        ),
      ].sort();
    expect(families(liteEn)).toEqual(families(liteRu));
    for (const [locale, overrides] of [
      ["en", liteEn],
      ["ru", liteRu],
    ] as const) {
      for (const [key, text] of Object.entries(overrides)) {
        const original = CATALOGS[locale][key];
        expect(original, key).toBeTruthy();
        expect(text.trim(), key).not.toBe("");
        for (const placeholder of text.match(/\{\{\w+\}\}/gu) ?? []) {
          expect(original, key).toContain(placeholder);
        }
      }
    }
  });
});
