import { randomUUID } from "node:crypto";

import type { PlanPreviewDto } from "@janosik/shared";

// Held only for MCP connections with large previews. Bound the total retained
// data across gateway sessions, and expire references independently of apply.
const MAX_PREVIEW_BYTES = 32 * 1024 * 1024;
const MAX_PREVIEWS = 128;
const PREVIEW_TTL_MS = 10 * 60_000;

interface StoredPreview {
  owner: object;
  preview: PlanPreviewDto;
  clientRunId?: string;
  bytes: number;
  expiresAt: number;
}

const previews = new Map<string, StoredPreview>();
let retainedBytes = 0;

function discard(id: string, entry: StoredPreview): void {
  if (previews.delete(id)) retainedBytes -= entry.bytes;
}

export function storePreview(
  owner: object,
  preview: PlanPreviewDto,
  clientRunId?: string,
): string | undefined {
  const bytes = Buffer.byteLength(JSON.stringify(preview));
  if (bytes > MAX_PREVIEW_BYTES) return undefined;
  const now = Date.now();
  // Entries have the same TTL and are ordered from oldest to newest.
  for (const [id, entry] of previews) {
    if (
      entry.expiresAt > now &&
      retainedBytes + bytes <= MAX_PREVIEW_BYTES &&
      previews.size < MAX_PREVIEWS
    ) {
      break;
    }
    discard(id, entry);
  }
  const id = randomUUID();
  previews.set(id, {
    owner,
    preview,
    bytes,
    expiresAt: now + PREVIEW_TTL_MS,
    ...(clientRunId !== undefined ? { clientRunId } : {}),
  });
  retainedBytes += bytes;
  return id;
}

export function findPreview(
  owner: object,
  boardId: string,
  previewId: string,
): StoredPreview | undefined {
  const entry = previews.get(previewId);
  if (!entry || entry.owner !== owner || entry.preview.boardId !== boardId)
    return undefined;
  if (entry.expiresAt <= Date.now()) {
    discard(previewId, entry);
    return undefined;
  }
  return entry;
}
