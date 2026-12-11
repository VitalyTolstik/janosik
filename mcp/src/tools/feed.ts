import { code, fitsResponse, respond, type ResponseFormat } from "../format.js";
import { respondDocument, type DocumentOutputOptions } from "./helpers.js";

interface FeedPage<Item> {
  items: Item[];
  nextCursor: string | null;
  metadata?: Record<string, unknown>;
}

export async function readFeedPage<Item extends { id: string }>({
  field,
  fetchPage,
  render,
  format,
  limit,
  outputPath,
  output,
}: {
  field: string;
  fetchPage: (limit?: number) => Promise<FeedPage<Item>>;
  render: (
    items: Item[],
    nextCursor: string | null,
    metadata?: Record<string, unknown>,
  ) => string;
  format: ResponseFormat;
  limit?: number;
  outputPath?: string;
  output: DocumentOutputOptions;
}) {
  for (;;) {
    const { items, nextCursor, metadata } = await fetchPage(limit);
    const page = { ...metadata, [field]: items, next_cursor: nextCursor };
    if (outputPath !== undefined) {
      return respondDocument(
        output,
        { outputPath, response_format: format },
        page,
        () => render(items, nextCursor, metadata),
      );
    }
    const markdown = render(items, nextCursor, metadata);
    if (fitsResponse(page, markdown)) return respond(format, page, markdown);

    if (items.length <= 1) {
      // Preserve the item's position and the server's cursor. A client may
      // save this exact page with the original input cursor and limit 1.
      const id = items[0]?.id;
      return respond(
        format,
        {
          ...metadata,
          [field]: id === undefined ? [] : [{ id }],
          next_cursor: nextCursor,
          omitted_item_id: id ?? null,
          truncated: true,
        },
        `Item ${code(id ?? "")} exceeds the response limit. Repeat with the same input cursor, limit 1 and outputPath to save the complete item.` +
          (nextCursor ? `\n\n_more: next_cursor = ${code(nextCursor)}_` : ""),
      );
    }
    // Ask the server for the cursor of the shorter page, rather than
    // synthesizing one or keeping the cursor for rows we didn't return.
    limit = Math.floor(items.length / 2);
  }
}
