import { readFileSync } from "node:fs";
import { checkCapacity, compareCapacity } from "./lib/gate.mjs";

const [profile, path, referencePath] = process.argv.slice(2);
const baseline = JSON.parse(
  readFileSync(new URL("./baselines.json", import.meta.url), "utf8"),
);
const report = JSON.parse(readFileSync(path, "utf8"));
// A runner must never silently compare its timings against a laptop.
if (process.env.GITHUB_ACTIONS && !referencePath) {
  throw new Error("Missing same-runner reference report");
}
console.log(
  referencePath
    ? compareCapacity(
        report,
        profile,
        JSON.parse(readFileSync(referencePath, "utf8")),
      )
    : checkCapacity(report, profile, baseline.p95Ms[profile]),
);
