import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import manifest from "./journal-manifest.json" with { type: "json" };

// Publish only contract keys and counts. Never include request identifiers,
// database rows, raw payloads or test logs in the artifact or step summary.
const suite = process.argv[2];
const dir = process.env.JOURNAL_COVERAGE_DIR;
if (!dir || !["http", "mcp"].includes(suite))
  throw new Error("Missing journal suite or coverage directory");
mkdirSync(dir, { recursive: true });
const gaps = new Set();
const checked = new Set();
const results = new Map();
const files = readdirSync(dir).filter(
  (name) =>
    name === suite + ".json" ||
    (suite === "mcp" && name === "sdk.json") ||
    (suite === "http" && /^requests-[a-zA-Z0-9._-]+\.json$/.test(name)),
);
if (!files.includes(suite + ".json")) gaps.add("Missing " + suite + " report");
for (const file of files) {
  const report = JSON.parse(readFileSync(join(dir, file), "utf8"));
  for (const gap of report.gaps) gaps.add(report.suite + " / " + gap);
  for (const key of report.checked) {
    if (file === suite + ".json") checked.add(key);
    else {
      const match = /^(.+) (accepted|rejected)$/.exec(key);
      if (!match) continue;
      if (!results.has(match[1])) results.set(match[1], new Set());
      results.get(match[1]).add(match[2]);
    }
  }
}
const requireScenario = (key, outcome) => {
  if (!results.get(key)?.has(outcome))
    gaps.add("Missing application case / " + key + " " + outcome);
};
const requireCheck = (key) => {
  if (!checked.has(key)) gaps.add("Missing probe / " + key);
};
if (suite === "http") {
  if (!results.size)
    gaps.add("No application requests observed in end-to-end scenarios");
  // Both outcomes are mandatory unless the reviewed baseline documents
  // a narrower set. A registration smoke test cannot replace a real case.
  const baseline = manifest.application;
  const exceptions = new Set();
  for (const key of Object.values(baseline).flat()) {
    if (exceptions.has(key) || !Object.hasOwn(manifest.routes, key))
      gaps.add("Invalid scenario exception / " + key);
    exceptions.add(key);
  }
  for (const key of Object.keys(manifest.routes)) {
    requireCheck(key);
    // A failed OAuth redirect counts as a rejection even though the
    // transport returned 302/303. Anonymous probes and the application
    // tests complement one another. Share writes always return 405.
    // Liveness is deliberately independent of I/O and always returns 200.
    // The dependency-sensitive readiness endpoint must cover both outcomes.
    const observed = (outcome) =>
      results.get(key)?.has(outcome) ||
      checked.has("probe " + key + " " + outcome);
    if (
      !["POST share/:token", "POST share/:token/{*rest}"].includes(key) &&
      !observed("accepted")
    )
      gaps.add("No successful request / " + key);
    if (key !== "GET health" && !observed("rejected"))
      gaps.add("No rejected request / " + key);
    if (manifest.probes.accepted.includes(key))
      requireCheck("probe " + key + " accepted");
    if (!manifest.probes.acceptedOnly.includes(key))
      requireCheck("probe " + key + " rejected");
    if (baseline.probeOnly.includes(key)) continue;
    if (!baseline.rejectedOnly.includes(key)) requireScenario(key, "accepted");
    if (!baseline.acceptedOnly.includes(key)) requireScenario(key, "rejected");
  }
  for (const action of manifest.actions) {
    requireCheck("command " + action + " rejected");
    requireCheck("command " + action + " changed");
  }
  for (const code of manifest.codes) requireCheck("code " + code);
  for (const event of manifest.browser) {
    requireCheck(event);
    requireCheck(event + " receipt");
  }
  for (const queue of manifest.queues)
    for (const step of ["queued", "started", "completed", "failed"])
      requireCheck(queue + " job_" + step);
  for (const dependency of manifest.outbound)
    for (const outcome of [" accepted", " refused"])
      requireCheck(dependency + outcome);
  for (const proxy of ["nginx", "caddy"])
    for (const result of [
      "api 413",
      "api 499",
      "api 502",
      "api 504",
      "asset 404",
      "app 200",
      "app 200 attempt 1",
      "app 200 attempt 2",
    ])
      requireCheck(proxy + " " + result);
  for (const key of [
    "TOTP accepted",
    "TOTP refused",
    "TOTP setup",
    "empty security form",
    "allowlist applied",
    "test mail",
    "notification settings unchanged",
    "notification settings updated",
    "retention applied",
    "retention conflicted",
    "retention replayed",
    "password accepted",
    "operator denied",
    "history refused",
    "cached app",
    "static asset",
    "journal.health",
    "journal.unknown",
    "journal.retention",
    "changed",
    "replayed",
    "master detail",
    "master history",
    "early parser",
    "unmatched",
    "static app",
    "cached asset",
    "journal.read",
    "journal.ingest",
  ])
    requireCheck(key);
} else {
  for (const name of manifest.tools) {
    requireCheck(name + " rejection");
    requireScenario(name, "accepted");
  }
  for (const name of manifest.sdkRejected) requireScenario(name, "rejected");
  requireCheck("janosik_whoami success upstream");
}
const traffic = Object.fromEntries(
  [...results]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, outcomes]) => [key, [...outcomes].sort()]),
);
const missing = [...gaps].sort();
writeFileSync(
  join(dir, "summary.json"),
  JSON.stringify(
    { suite, contracts: checked.size, traffic, gaps: missing },
    null,
    2,
  ) + "\n",
);
const lines = [
  "### Journal coverage · " + suite,
  "",
  checked.size +
    " contract checks" +
    (suite === "http"
      ? ", " + results.size + " routes also exercised by application scenarios"
      : ", " + results.size + " tools exercised by SDK scenarios") +
    ", " +
    missing.length +
    " gaps.",
  "",
];
for (const key of missing.slice(0, 100))
  lines.push("- " + key.replaceAll(/[^a-zA-Z0-9 _./:{}*-]/g, ""));
if (missing.length > 100)
  lines.push("Full gap list in the journal coverage artifact.");
const output = lines.join("\n") + "\n";
console.log(output);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, output);
if (missing.length) process.exitCode = 1;
