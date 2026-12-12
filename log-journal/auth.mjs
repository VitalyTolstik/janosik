import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  chmodSync,
  linkSync,
  unlinkSync,
} from "node:fs";

const tokenPattern = /^[a-f0-9]{64}$/;

function readOrCreateToken(file) {
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = file + "." + randomBytes(8).toString("hex");
  try {
    writeFileSync(temporary, randomBytes(32).toString("hex"), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    try {
      linkSync(temporary, file);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return readFileSync(file, "utf8").trim();
}

export function createJournalAuthorization(files) {
  const roles = ["write", "mcp", "read", "manage"];
  if (
    roles.some(
      (role) => typeof files?.[role] !== "string" || !files[role].trim(),
    )
  )
    throw new Error("Missing journal credentials file");
  const tokens = new Map();
  const used = new Set();
  for (const role of roles) {
    const file = files[role];
    const token = readOrCreateToken(file);
    if (!tokenPattern.test(token) || used.has(token))
      throw new Error("Invalid journal credential");
    used.add(token);
    chmodSync(file, 0o600);
    tokens.set(role, Buffer.from(token, "hex"));
  }

  return (req, role) => {
    const value = req.headers.authorization;
    if (typeof value !== "string" || !value.startsWith("Bearer ")) return false;
    const token = value.slice(7);
    return (
      tokens.has(role) &&
      tokenPattern.test(token) &&
      timingSafeEqual(Buffer.from(token, "hex"), tokens.get(role))
    );
  };
}
