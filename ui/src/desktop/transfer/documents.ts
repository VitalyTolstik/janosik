import {
  EXPORT_APP,
  EXPORT_SCHEMA_VERSION,
  parseExport,
  type Board,
} from "@janosik/shared";
import { createId } from "@/utils/id";
import { downloadBlob, timestampedFilename } from "@/utils/download";
import { localTransport } from "@/utils/transport-readiness";
import { clientFetch, desktopUsesNativeExport } from "../transport";

export const JSON_LIMIT = 12 * 1024 * 1024;
export const ARCHIVE_LIMIT = 512 * 1024 * 1024;

export interface Submission {
  key: string;
  body: string | File;
}

export class TransferError extends Error {
  constructor(
    public readonly code: "busy" | "large" | "invalid" | "disk" | "unavailable",
    public readonly available?: number,
    public readonly required?: number,
  ) {
    super(code);
  }
}

export async function selectedFile(file: File): Promise<Submission> {
  const json = file.name.toLowerCase().endsWith(".json");
  if (!json && !file.name.toLowerCase().endsWith(".janosik"))
    throw new TransferError("invalid");
  if (file.size > (json ? JSON_LIMIT : ARCHIVE_LIMIT))
    throw new TransferError("large");
  if (!json) return { key: createId(), body: file };
  const raw = await file.text();
  try {
    const boards = parseExport(raw, { maxBoards: 1 });
    if (boards.length !== 1) throw new TransferError("invalid");
    // Whitespace in a pretty-printed JSON document should not push a
    // valid compact export over the local request size limit.
    const body = JSON.stringify({
      app: EXPORT_APP,
      schemaVersion: EXPORT_SCHEMA_VERSION,
      exportedAt: Date.now(),
      boards,
    });
    return { key: createId(), body };
  } catch {
    throw new TransferError("invalid");
  }
}

async function check(response: Response) {
  if (response.ok) return;
  if (response.status === 413) throw new TransferError("large");
  if (response.status === 503) throw new TransferError("busy");
  if (response.status === 400 || response.status === 409)
    throw new TransferError("invalid");
  if (response.status === 507) {
    const value = (await response.json()) as {
      availableBytes: number;
      requiredBytes: number;
    };
    throw new TransferError("disk", value.availableBytes, value.requiredBytes);
  }
  throw new TransferError("unavailable");
}

async function ready() {
  if (!(await localTransport?.drain())) throw new TransferError("busy");
}

export async function submit(input: Submission) {
  await ready();
  const response = await clientFetch("/api/v1/boards/import", {
    method: "POST",
    headers: {
      "Content-Type":
        typeof input.body === "string"
          ? "application/json"
          : "application/octet-stream",
      "Idempotency-Key": input.key,
    },
    body: input.body,
  });
  await check(response);
  const items = (await response.json()) as Board[];
  const id = items[0]?.id;
  if (!id || !/^[A-Za-z0-9_-]{1,128}$/u.test(id))
    throw new TransferError("unavailable");
  return id;
}

export async function download(boardId: string, local: boolean) {
  await ready();
  const jsonName = timestampedFilename("janosik");
  const filename = local ? jsonName.replace(/\.json$/u, ".janosik") : jsonName;
  if (desktopUsesNativeExport()) {
    const { invoke } = await import("@tauri-apps/api/core");
    try {
      await invoke("desktop_save_board_file", { boardId, local, filename });
    } catch (error) {
      const failure = error as {
        code?: unknown;
        available?: unknown;
        required?: unknown;
      } | null;
      if (
        failure?.code === "disk" &&
        typeof failure.available === "number" &&
        typeof failure.required === "number"
      )
        throw new TransferError("disk", failure.available, failure.required);
      if (failure?.code === "busy" || failure?.code === "large")
        throw new TransferError(failure.code);
      throw new TransferError("unavailable");
    }
    return;
  }
  const path = "/api/v1/boards/" + encodeURIComponent(boardId) + "/export";
  const response = await clientFetch(local ? path + "?attachments=1" : path);
  await check(response);
  downloadBlob(filename, await response.blob());
}
