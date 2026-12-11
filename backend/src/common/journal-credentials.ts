import { readFile } from "node:fs/promises";

export function journalCredentials(role: "WRITE" | "READ" | "MANAGE") {
  let token: string | undefined;
  return async (): Promise<Record<string, string>> => {
    const file = process.env[`JANOSIK_JOURNAL_${role}_TOKEN_FILE`];
    if (!file) return {};
    token ??= (await readFile(file, "utf8")).trim();
    return { Authorization: `Bearer ${token}` };
  };
}
