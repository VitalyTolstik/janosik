import { NotFoundException } from "@nestjs/common";
import { cardIssueKeyNumber, type JournalCardLookup } from "@janosik/shared";

export function journalObjectId(value?: string): string | undefined {
  return value &&
    /^(?:c[a-z0-9]{24}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(
      value,
    )
    ? value
    : undefined;
}

/** Only thrown after the board membership check and a card-specific miss.
 * Keep the public 404 identical. A key-shaped ID does not prove a card exists. */
export class CardLookupMiss extends NotFoundException {
  readonly lookup: JournalCardLookup;

  constructor(by: "id" | "key", value: string) {
    super("Card not found");
    const key = value.trim().toUpperCase();
    if (cardIssueKeyNumber(key) !== null) {
      this.lookup = {
        reason: by === "id" ? "key_as_id" : "key_not_found",
        ...(/^[A-Z0-9]{1,12}-[0-9]{1,16}$/.test(key) ? { key } : {}),
      };
    } else {
      this.lookup =
        by === "key"
          ? { reason: "invalid_key" }
          : { reason: "id_not_found", id: journalObjectId(value) };
    }
  }
}
