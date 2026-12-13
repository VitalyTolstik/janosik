import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ADMIN_AUDIT_ACTIONS } from "../shared/src/admin.ts";

const root = resolve(import.meta.dirname, "..");
if (!process.argv[2]) throw new Error("Specify a new snapshot directory.");
const output = resolve(process.argv[2]);
const source = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();
const brandPaths = [
  "src/tokens.css",
  "src/site-tokens.css",
  "assets/logo/janosik-mark.svg",
  "assets/og/janosik-og.svg",
  "assets/og/janosik-og.png",
];
// The manifest identifies a specific product tree. Do not silently label edits
// as HEAD, including staged changes and files absent from the source commit.
const inputs = [
  "package.json",
  "contracts/openapi.yaml",
  "shared/src/admin.ts",
  "scripts/export-docs.mjs",
  ...brandPaths.map((name) => "brand/" + name),
];
const bytes = new Map();
for (const input of inputs) {
  const committed = execFileSync("git", ["show", source + ":" + input], {
    cwd: root,
    maxBuffer: 8 * 1024 * 1024,
  });
  const local = readFileSync(join(root, input));
  if (
    !local.equals(committed) &&
    (input.endsWith(".png") ||
      local.toString("utf8").replaceAll("\r\n", "\n") !==
        committed.toString("utf8"))
  ) {
    throw Error("Commit snapshot inputs before exporting: " + input);
  }
  bytes.set(input, committed);
}
const { version } = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);
const sha256 = {};
const json = (value) => JSON.stringify(value, null, 2) + "\n";
function put(name, data) {
  const file = join(output, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data, { flag: "wx" });
  sha256[name] = createHash("sha256").update(data).digest("hex");
}
// Never copy a checkout, .env, instance data or build output into the snapshot.
mkdirSync(dirname(output), { recursive: true });
mkdirSync(output);
put("public/openapi.yaml", bytes.get("contracts/openapi.yaml"));
put("audit-actions.json", json([...ADMIN_AUDIT_ACTIONS].sort()));
for (const path of brandPaths) {
  put("vendor/brand/" + path, bytes.get("brand/" + path));
}
writeFileSync(join(output, "product.json"), json({ version, source, sha256 }), {
  flag: "wx",
});
console.log("Exported Janosik", version, source, "to", output);
