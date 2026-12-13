import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ADMIN_AUDIT_ACTIONS } from "@janosik/shared";

it("exports the exact master audit list independently of the website", () => {
  const temp = mkdtempSync(join(tmpdir(), "janosik-export-"));
  try {
    const root = resolve(__dirname, "../../..");
    const dir = join(temp, "snapshot");
    execFileSync(
      process.execPath,
      ["--import", "tsx", "scripts/export-docs.mjs", dir],
      { cwd: root },
    );
    const actions: string[] = JSON.parse(
      readFileSync(join(dir, "audit-actions.json"), "utf8"),
    );
    expect(actions).toEqual([...ADMIN_AUDIT_ACTIONS].sort());
    expect(new Set(actions).size).toBe(actions.length);
    expect(actions).not.toContain("share.updated");
    expect(readFileSync(join(dir, "public/openapi.yaml"), "utf8")).toEqual(
      readFileSync(join(root, "contracts/openapi.yaml"), "utf8").replace(
        /\r\n/g,
        "\n",
      ),
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
