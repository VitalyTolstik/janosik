import { JournalLinks, noteFacts } from "./journal-entities";
import { currentJournalCapture } from "./request-context";

type ChildKind =
  | "card"
  | "column"
  | "checklist"
  | "item"
  | "epic"
  | "label"
  | "share"
  | "link";

// Collect just the rows returned by the UPDATE. Do not publish any of a
// transaction's targets until its board lock has committed successfully.
export class BoardCascadeJournal {
  private readonly links = new JournalLinks();

  constructor(private readonly boardId: string) {}

  record(
    kind: ChildKind,
    rows: { id: string; issueKey?: string | null; issueNumber?: bigint }[],
  ) {
    for (const row of rows) {
      const key = row.issueNumber
        ? "EP-" + row.issueNumber
        : (row.issueKey ?? undefined);
      this.links.add(kind, row.id, "target", this.boardId, key);
    }
  }

  committed(change: "deleted" | "restored") {
    noteFacts({ change });
    const capture = currentJournalCapture();
    if (!capture) return;
    this.links.add("board", this.boardId, "target", this.boardId);
    for (const [key, ref] of this.links.refs) capture.entities.set(key, ref);
  }
}
