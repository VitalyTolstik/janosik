import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const script = fileURLToPath(
  new URL("../../scripts/ensure-pagefind.mjs", import.meta.url),
);

it("repairs an empty Pagefind manifest from both languages and keeps a good build intact", ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), "janosik-pagefind-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const output = join(cwd, "dist");
  const bundle = join(output, "pagefind");
  mkdirSync(bundle, { recursive: true });
  const entry = join(bundle, "pagefind-entry.json");
  writeFileSync(entry, "");
  const run = () =>
    execFileSync(process.execPath, [script], { cwd, stdio: "pipe" });
  const page = (lang: string, text: string) =>
    writeFileSync(
      join(output, lang + ".html"),
      `<!doctype html><html lang="${lang}"><body data-pagefind-body><h1>${text}</h1></body></html>`,
    );
  page("en", "Self hosting");
  expect(run).toThrow(/Missing Pagefind language: ru/);
  page("ru", "Установка на своём сервере");
  writeFileSync(entry, "");
  run();
  const data = JSON.parse(readFileSync(entry, "utf8"));
  expect(data.languages).toMatchObject({
    en: { page_count: 1 },
    ru: { page_count: 1 },
  });
  // Reindexing a valid site would pick up this additional page.
  writeFileSync(
    join(output, "extra.html"),
    readFileSync(join(output, "en.html")),
  );
  run();
  expect(JSON.parse(readFileSync(entry, "utf8"))).toEqual(data);
}, 15000);
