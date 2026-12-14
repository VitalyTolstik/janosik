import { readFileSync } from "node:fs";
import { checkCapacity } from "./lib/gate.mjs";

const [profile, path] = process.argv.slice(2);
const baseline = JSON.parse(
  readFileSync(new URL("./baselines.json", import.meta.url), "utf8"),
);
const report = JSON.parse(readFileSync(path, "utf8"));
console.log(checkCapacity(report, profile, baseline.p95Ms[profile]));
