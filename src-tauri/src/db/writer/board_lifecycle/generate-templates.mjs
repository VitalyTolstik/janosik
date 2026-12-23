// Regenerate from the repository root with Node.js after npm ci:
// node --import tsx src-tauri/src/db/writer/board_lifecycle/generate-templates.mjs
// Keep the shared plans authoritative. The importer allocates all real ids.
// Dates relative to the Unix epoch are rebased to the creator's local date.
import { writeFileSync } from "node:fs";
import { format } from "prettier";
import {
  BOARD_STARTER_LOCALES,
  boardStarterPlan,
} from "../../../../../shared/src/board-starter.ts";
import { BOARD_TEMPLATE_IDS } from "../../../../../shared/src/board-templates.ts";
import { boardTemplatePlan } from "../../../../../shared/src/board-template-plan.ts";

function plan(id, locale) {
  let index = 0;
  // The importer iterates a sorted map when assigning issue numbers.
  const next = () => "i" + String(++index).padStart(3, "0");
  if (id !== "starter") return boardTemplatePlan(id, locale, next, 0);
  const { columns, card, checklist } = boardStarterPlan(locale, next);
  return {
    columns: columns.map((col) => ({
      ...col,
      cardIds: col.id === card.columnId ? [card.id] : [],
    })),
    labels: [],
    cards: [
      {
        ...card,
        checklists: [
          {
            ...checklist,
            items: checklist.items.map((item) => ({ ...item, done: false })),
          },
        ],
      },
    ],
  };
}

const templates = {};
for (const id of ["starter", ...BOARD_TEMPLATE_IDS]) {
  templates[id] = {};
  for (const locale of BOARD_STARTER_LOCALES) {
    const { columns, labels, cards } = plan(id, locale);
    templates[id][locale] = {
      columns,
      labels,
      cards: Object.fromEntries(
        cards.map(({ columnId, ...card }) => [card.id, card]),
      ),
    };
  }
}
writeFileSync(
  new URL("./templates.json", import.meta.url),
  await format(JSON.stringify(templates), { parser: "json" }),
);
