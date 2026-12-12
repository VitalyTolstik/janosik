import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import { env } from "@/config/env";

// A collector cursor exposes a file number and a global row number. Seal both
// using a key specific to this connection and exact lookup. A token can cross
// API replicas, but never substitutes for the live PAT grant or owner filter.
function key(owner: string, requestId: string) {
  return createHmac("sha256", env.JWT_SECRET)
    .update("janosik:own-journal:v1:")
    .update(owner)
    .update(":")
    .update(requestId)
    .digest();
}

const position = /^\d{1,10}:\d{1,10}$/;

export function nextOwnPage(owner: string, requestId: string, cursor: string) {
  if (!position.test(cursor)) throw new BadRequestException("Invalid cursor");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(owner, requestId), iv);
  const data = Buffer.concat([
    cipher.update(cursor.padEnd(21), "ascii"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

export function ownPagePosition(
  owner: string,
  requestId: string,
  token: unknown,
) {
  if (token === undefined) return;
  if (typeof token === "string" && /^[\w-]{66}$/.test(token)) {
    const data = Buffer.from(token, "base64url");
    if (data.toString("base64url") === token) {
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          key(owner, requestId),
          data.subarray(0, 12),
        );
        decipher.setAuthTag(data.subarray(12, 28));
        const decoded = Buffer.concat([
          decipher.update(data.subarray(28)),
          decipher.final(),
        ])
          .toString("ascii")
          .trimEnd();
        if (position.test(decoded)) return decoded;
      } catch {
        // Tampered and cross-connection cursors receive the same response.
      }
    }
  }
  throw new BadRequestException("Invalid cursor");
}
