import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { frontendCspDirectives, inlineScriptHashes } from "./csp";

describe("frontend CSP", () => {
  const sha = (body: string) =>
    `'sha256-${createHash("sha256").update(body).digest("base64")}'`;

  it("uses only plain inline scripts from the deployed UI entry point", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "janosik-csp-"));
    try {
      fs.writeFileSync(
        path.join(dir, "index.html"),
        [
          "<script>\r\npreflight();\r\n</script>",
          '<script type="module" src="/a.js"></script>',
          '<script src="/other.js">ignored()</script>',
          '<script type="application/json">{"a":1}</script>',
          "<script>boot()</script><script>boot()</script>",
          "<script></script><script>incomplete",
        ].join(""),
      );
      fs.writeFileSync(
        path.join(dir, "other.html"),
        "<script>ignored()</script>",
      );
      expect(frontendCspDirectives(dir)["script-src"]).toEqual([
        "'self'",
        ...[sha("\npreflight();\n"), sha("boot()")].sort(),
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not grant hashes without a UI", () => {
    expect(frontendCspDirectives("")["script-src"]).toEqual(["'self'"]);
    expect(inlineScriptHashes(["/does/not/exist"])).toEqual([]);
  });

  it("matches the script emitted in both localized recovery documents", () => {
    const files = ["gateway.html", "gateway-ru.html"].map((name) =>
      path.resolve(__dirname, "../../../deploy/errors", name),
    );
    const hashes = inlineScriptHashes(files);
    expect(hashes).toHaveLength(1);
    for (const file of files) {
      const script = fs
        .readFileSync(file, "utf8")
        .split("<script>")[1]
        .split("</script>")[0];
      expect(hashes).toEqual([sha(script.replace(/\r\n?/g, "\n"))]);
    }
  });
});
