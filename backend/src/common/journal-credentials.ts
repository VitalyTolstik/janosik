import { readFile } from "node:fs/promises";

export function journalCredentials(role: "WRITE" | "READ" | "MANAGE") {
  return async (): Promise<Record<string, string>> => {
    const file = process.env[`JANOSIK_JOURNAL_${role}_TOKEN_FILE`];
    const token = file && (await readFile(file, "utf8")).trim();
    if (!token || !/^[a-f0-9]{64}$/.test(token))
      throw new Error("Missing journal credential");
    return { Authorization: `Bearer ${token}` };
  };
}
