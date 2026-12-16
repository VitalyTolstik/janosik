import { appendFileSync } from "node:fs";
import { env } from "node:process";

// Fetch only job and artifact metadata. A missing token, a transient API
// outage or an incomplete page must never hide the dependency results.
async function metadata(context, request, resource) {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN } =
    context;
  if (!GH_TOKEN) return [];
  try {
    const base = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
    const response = await request(`${base}/${resource}?per_page=100`, {
      headers: {
        Authorization: "Bearer " + GH_TOKEN,
        Accept: "application/vnd.github+json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return [];
    const key = resource.split("/").at(-1);
    const rows = (await response.json())[key];
    return Array.isArray(rows)
      ? rows.filter(
          (row) =>
            Number.isSafeInteger(row?.id) && typeof row.name === "string",
        )
      : [];
  } catch {
    return [];
  }
}

function reportFor(job, shard, artifacts) {
  const name = {
    "browser-e2e-shard": "browser-e2e-report-" + shard,
    "browser-e2e-admin-core": "browser-e2e-admin-core-" + shard,
    "browser-e2e-admin-global": "browser-e2e-admin-global",
    "browser-e2e-no-mail": "browser-e2e-no-mail-report",
    "browser-e2e-quarantine": "browser-e2e-quarantine",
    "security-contract": "browser-security-report",
  }[job.name.split(" (")[0]];
  if (!name) return;
  // The artifact API lists all attempts of the run, including old failures.
  return artifacts.find(
    (item) =>
      item.name === name &&
      !item.expired &&
      Date.parse(item.created_at) >= Date.parse(job.started_at) &&
      Date.parse(item.created_at) <= Date.parse(job.completed_at),
  );
}

function label(value) {
  return String(value)
    .replace(/[^\p{L}\d _.:/+()-]/gu, " ")
    .slice(0, 100);
}

export async function fullReport(context, request = fetch) {
  const {
    GITHUB_SERVER_URL,
    GITHUB_REPOSITORY,
    GITHUB_RUN_ID,
    GITHUB_RUN_ATTEMPT,
    GITHUB_SHA,
  } = context;
  const repo = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}`;
  const run = `${repo}/actions/runs/${GITHUB_RUN_ID}`;
  const link = `[Run ${GITHUB_RUN_ID}](${run})`;
  const lines = [
    `### Full CI · ${link} · attempt ${GITHUB_RUN_ATTEMPT}`,
    `[${GITHUB_SHA.slice(0, 12)}](${repo}/commit/${GITHUB_SHA})`,
    "",
  ];
  const checks = Object.entries(JSON.parse(context.NEEDS || "{}"));
  if (!checks.length)
    return lines.join("\n") + "\nIncomplete report. No job results.\n";
  const count = (result) =>
    checks.filter(([, check]) => check.result === result).length;
  lines.push(
    [
      `${count("success")}/${checks.length} groups passed`,
      `${count("failure")} failed`,
      `${count("cancelled")} cancelled`,
      `${count("skipped")} skipped`,
    ].join(" · "),
  );
  if (count("success") === checks.length) return lines.join("\n") + "\n";

  const [jobs, artifacts] = await Promise.all([
    metadata(context, request, "attempts/" + GITHUB_RUN_ATTEMPT + "/jobs"),
    metadata(context, request, "artifacts"),
  ]);
  const groups = new Map();
  for (const [id, { result }] of checks) {
    if (result === "success") continue;
    const name =
      id === "demo-fixture-integration" ? "demo:fixture:integration" : id;
    const issues = jobs.filter(
      (job) =>
        job.name?.split(" (")[0] === name &&
        job.conclusion &&
        job.conclusion !== "success",
    );
    if (!issues.some((job) => job.conclusion === result)) {
      groups.set(label(result) + " | " + label(id), [link]);
    }
    for (const job of issues) {
      const shard = / \((\d+)\)$/u.exec(job.name)?.[1];
      const step =
        Array.isArray(job.steps) &&
        job.steps.find((item) =>
          ["failure", "cancelled"].includes(item?.conclusion),
        );
      const group = label(shard ? name : job.name);
      const key =
        `${label(job.conclusion)} | ${group}` +
        (step ? ` · ${label(step.name)}` : "");
      const artifact = reportFor(job, shard, artifacts);
      const logs = `[${shard ? "Shard " + shard : "Logs"}](${run}/job/${job.id})`;
      const detail = artifact
        ? `${logs} [traces](${run}/artifacts/${artifact.id})`
        : logs;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(detail);
    }
  }
  lines.push(
    "",
    "| Result | Check and step | Details |",
    "| --- | --- | --- |",
  );
  for (const [key, links] of groups)
    lines.push(`| ${key} | ${links.join(" · ")} |`);
  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  appendFileSync(env.GITHUB_STEP_SUMMARY, await fullReport(env));
}
