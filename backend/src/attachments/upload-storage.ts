import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { BadRequestException } from "@nestjs/common";
import path from "node:path";

import { diskStorage } from "multer";
import { env } from "@/config/env";

/**
 * Upload plumbing (TASK-155): multer writes the multipart body straight to a
 * `.tmp-*` file in the blob root instead of buffering up to 25 MB per request
 * in memory. The service validates the file, then `rename`s it into place
 * (same filesystem, atomic); the temp sweep (TASK-148) collects anything a
 * crash leaves behind.
 */

/**
 * The blob root for both multer and StorageService. A relative
 * `UPLOAD_DIR` is anchored to the backend package, not the process cwd.
 */
export function uploadRoot(root = env.UPLOAD_DIR): string {
  const base = path.join(__dirname, "..", "..");
  const configured = root.trim();
  return configured.length > 0
    ? path.resolve(base, configured)
    : path.join(base, "data", "uploads");
}

/** multer engine: stream into `<upload root>/.tmp-<uuid>`. */
export function tempUploadStorage(dir: string) {
  return diskStorage({
    destination: (_req, _file, cb) => {
      mkdir(dir, { recursive: true })
        .then(() => cb(null, dir))
        .catch((error: unknown) => cb(error as Error, dir));
    },
    // The client name is only display metadata. No part of it goes to disk.
    filename: (_req, _file, cb) => cb(null, ".tmp-" + randomUUID()),
  });
}

const TEMP_NAME =
  /^\.tmp-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/**
 * Multer owns scratch files directly inside the configured upload directory.
 * Reconstruct the path from the trusted root and the server UUID before any
 * read, rename or removal. A caller never gets a general filesystem handle.
 */
export async function temporaryUpload(root: string, candidate: unknown) {
  const name = typeof candidate === "string" ? path.basename(candidate) : "";
  const invalid = () =>
    new BadRequestException({ field: "file", message: "Invalid upload" });
  if (!TEMP_NAME.test(name)) throw invalid();
  const scratch = path.join(root, name);
  if (candidate !== scratch) throw invalid();

  const stats = await lstat(scratch);
  if (!stats.isFile() || stats.nlink !== 1) throw invalid();
  const openScratch = () =>
    open(scratch, constants.O_RDONLY | constants.O_NOFOLLOW);
  return {
    /** Read a bounded prefix for type detection without buffering the body. */
    async prefix(bytes = 4096): Promise<Buffer> {
      const handle = await openScratch();
      try {
        const buffer = Buffer.alloc(bytes);
        const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
    async stream() {
      const handle = await openScratch();
      return handle.createReadStream();
    },
    moveTo: (destination: string) => rename(scratch, destination),
    remove: () => rm(scratch, { force: true }),
  };
}

export type TemporaryUpload = Awaited<ReturnType<typeof temporaryUpload>>;
