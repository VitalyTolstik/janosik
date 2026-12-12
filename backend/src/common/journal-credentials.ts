import { readFile } from "node:fs/promises";

export function journalCredentials(role: "WRITE" | "READ" | "MANAGE") {
  let token: string | undefined;
  return async (): Promise<Record<string, string>> => {
    const file = process.env[`JANOSIK_JOURNAL_${role}_TOKEN_FILE`];
    if (!file) return {};
    if (!token) {
      const current = (await readFile(file, "utf8")).trim();
      if (!/^[a-f0-9]{64}$/.test(current))
        throw new Error("Missing journal credential");
      token = current;
    }
    return { Authorization: `Bearer ${token}` };
  };
}
