import { it, expect } from "vitest";
import { adminMessage } from "./admin-i18n";
import { actions, labels } from "./journal-catalog";
import { journalDiagnosis } from "./journal-diagnosis";
// Docker builds the UI without backend sources. Load this module only
// when running the cross-workspace contract from a full checkout.
const operations = import.meta.glob<{
  journalOperation: (path: string, method: string) => string;
}>("../../../backend/src/common/journal-operation.ts", { eager: true });

// Contract across build workspaces. Only static declarations, never live data.
const controllers = import.meta.glob<string>(
  "../../../backend/src/**/*.controller.ts",
  { query: "?raw", import: "default", eager: true },
);
const mcp = import.meta.glob<string>(
  ["../../../mcp/src/**/*.ts", "!../../../mcp/src/**/*.test.ts"],
  { query: "?raw", import: "default", eager: true },
);
const sources = import.meta.glob<string>(
  [
    "../../../log-journal/{boot,proxy,server}.mjs",
    "../../../backend/src/{main,ops/queue-journal,common/redis-throttler-storage,realtime/realtime.service,health/health.service}.ts",
  ],
  { query: "?raw", import: "default", eager: true },
);

function check(event: string, code?: string) {
  for (const lang of ["ru", "en"] as const) {
    const info = journalDiagnosis(
      { id: "test", event, source: "api", level: "warn", time: 0, code },
      (k, p) => adminMessage(k, lang, p),
      lang,
    );
    expect(info.event, event).not.toBe(labels("service", lang));
    if (code) expect(info.recognized, code).toBe(true);
  }
}
it("classifies each static Nest route without copying request data", () => {
  const [{ journalOperation }] = Object.values(operations);
  const routes = new Set<string>();
  for (const [file, s] of Object.entries(controllers)) {
    const prefix = s.match(/@Controller\("([^"]+)"\)/)?.[1] ?? "";
    for (const hit of s.matchAll(
      /@(Get|Post|Patch|Put|Delete|Head|Options|All)\(([^)]*)\)/g,
    )) {
      const suffixes = [...hit[2].matchAll(/"([^"]+)"/g)].map((v) => v[1]);
      if (!suffixes.length) expect(hit[2].trim(), file).toBe("");
      for (const suffix of suffixes.length ? suffixes : [""]) {
        const path = "/api/v1/" + [prefix, suffix].filter(Boolean).join("/");
        const event = journalOperation(path, hit[1]);
        expect(event, path).not.toMatch(/^http\./);
        check(event);
        routes.add(hit[1] + " " + path);
      }
    }
  }
  expect(routes.size).toBeGreaterThan(200);
  expect(journalOperation("/api/v1/unknown/secret", "GET")).toBe("http.get");
  console.info("Journal route contracts", routes.size);
});
it("covers enabled and optional MCP tools, logger events, worker, boot and gateway codes", () => {
  const tools = new Set<string>();
  const text = Object.values(mcp).join("\n");
  for (const [, name] of text.matchAll(/"(janosik_[a-z_]+)"/g)) {
    tools.add(name);
    expect(actions(name.slice(8), "en"), name).toBeTruthy();
    check("tool." + name);
  }
  expect(tools.size).toBeGreaterThan(85);
  for (const [, event] of text.matchAll(
    /\b(?:logger|log)\??\.(?:info|warn|error|debug)\("([a-z_]+)"/g,
  ))
    check(event);
  const codes = new Set<string>();
  const raw =
    text.match(/const TOOL_CODES = new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? "";
  for (const [, code] of raw.matchAll(/"([a-z_]+)"/g)) codes.add(code);
  for (const [, code] of text.matchAll(
    /new GatewayHttpError\(\s*\d+,\s*"([a-z_]+)"/g,
  ))
    codes.add(code);
  for (const [, code] of Object.values(sources)
    .join("\n")
    .matchAll(
      /"((?:job|indexes|api|migrations|dependency|gateway|asset|journal_(?:open|operation))_[a-z_]+)"/g,
    ))
    codes.add(code);
  expect(codes.size).toBeGreaterThan(45);
  for (const code of codes) check("http_request", code);
  console.info(
    "Journal MCP tools",
    tools.size,
    "lifecycle and gateway codes",
    codes.size,
  );
});
