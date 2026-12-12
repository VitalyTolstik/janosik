import { expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { JournalHistoryRecord } from "@janosik/shared";
import { I18nProvider } from "@/i18n";
import { JournalRecordRow } from "./JournalRecordRow";

const ref = (hex: string) => "ref_" + hex.repeat(40);
const actors = (["session", "token", "user", "admin"] as const).map(
  (kind, i) => ({
    kind,
    ref: ref(String(i)),
    role: "actor" as const,
  }),
);

function heading(
  actor: "human" | "admin" | "agent" | "anonymous",
  value: string,
) {
  const record: JournalHistoryRecord = {
    id: "request",
    time: Date.UTC(2026, 11, 12),
    level: "info",
    source: "api",
    event: "get_board",
    context: { actor },
    outcome: "read",
    entities: [
      ...actors,
      { kind: "card", ref: ref("a"), role: "returned", key: "JC-1" },
      { kind: "card", ref: ref("b"), role: "target", key: "JC-2" },
      { kind: "card", ref: ref("c"), role: "scope", key: "JC-3" },
    ],
  };
  const rendered = render(
    <I18nProvider>
      <MemoryRouter>
        <JournalRecordRow
          record={record}
          object={{ kind: "card", value }}
          date="today"
          detailsExpired={false}
          activeCode=""
          onFind={vi.fn()}
          onNearby={vi.fn()}
          onHistory={vi.fn()}
          busy={false}
        />
      </MemoryRouter>
    </I18nProvider>,
  );
  return rendered.container.querySelector("summary")!;
}

it.each([
  ["human", "user"],
  ["admin", "admin"],
  ["agent", "token"],
  ["anonymous", undefined],
] as const)(
  "uses the %s identity instead of the first session link",
  (actor, kind) => {
    const summary = heading(actor, "jc-3");
    for (const entry of actors) {
      if (entry.kind === kind) expect(summary).toHaveTextContent(entry.ref);
      else expect(summary).not.toHaveTextContent(entry.ref);
    }
    expect(summary).toHaveTextContent("JC-3");
    expect(summary).not.toHaveTextContent("JC-2");
  },
);

it.each([
  [ref("c"), "JC-3"],
  ["id:old-identifier", "JC-1"],
])(
  "uses a matching reference or the server-pinned subject for %s",
  (value, key) => {
    expect(heading("human", value)).toHaveTextContent(key);
  },
);
