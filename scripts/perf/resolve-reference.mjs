import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import baseline from "./baselines.json" with { type: "json" };

function commit(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/i.test(value)) {
    throw new Error("Expected a full 40-character commit SHA");
  }
  return value.toLowerCase();
}

function scheduledRuns(branch) {
  if (!branch) throw new Error("Missing default branch");
  return JSON.parse(
    execFileSync(
      "gh",
      [
        "run",
        "list",
        "--workflow",
        "perf-nightly.yml",
        "--branch",
        branch,
        "--event",
        "schedule",
        "--status",
        "success",
        "--limit",
        "1000",
        "--json",
        "headSha,createdAt",
      ],
      { encoding: "utf8" },
    ),
  );
}

// Only successful scheduled runs advance the control. Manual comparisons and
// releases must never replace it. A lookup failure blocks the comparison.
export function resolveReference(env, history = scheduledRuns) {
  const candidate = commit(env.GITHUB_SHA);
  if (env.BASE_SHA) {
    const sha = commit(env.BASE_SHA);
    if (sha === candidate)
      throw new Error("The control must differ from the candidate");
    return { sha, source: "manual" };
  }

  const previous = history(env.DEFAULT_BRANCH)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
    .find((run) => commit(run.headSha) !== candidate);
  if (previous)
    return { sha: commit(previous.headSha), source: "last successful nightly" };

  const sha = commit(baseline.revision);
  if (sha === candidate)
    throw new Error("No distinct control revision available");
  return { sha, source: "initial fixed baseline" };
}

if (import.meta.main) {
  const { sha, source } = resolveReference(process.env);
  appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\n`);
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### HTTP capacity comparison\n\n` +
      `- Candidate \`${process.env.GITHUB_SHA}\`\n` +
      `- 50 agents against \`${sha}\` (${source})\n` +
      `- 100 and 500 agents against \`${baseline.revision}\` (fixed)\n`,
  );
}
