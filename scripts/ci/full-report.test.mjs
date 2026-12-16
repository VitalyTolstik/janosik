import assert from "node:assert/strict";
import test from "node:test";

import { fullReport } from "./full-report.mjs";

const env = {
  GITHUB_API_URL: "https://api.github.com",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_REPOSITORY: "owner/repo",
  GITHUB_RUN_ID: "100",
  GITHUB_RUN_ATTEMPT: "2",
  GITHUB_SHA: "a".repeat(40),
  GH_TOKEN: "private-value",
  NEEDS: JSON.stringify({
    "verify-ui": { result: "success" },
    "browser-e2e-shard": { result: "failure" },
    "verify-backend": { result: "cancelled" },
    "demo-fixture-integration": { result: "skipped" },
  }),
};

function shard(id, name) {
  return {
    id,
    name: "browser-e2e-shard (" + id + ")",
    conclusion: "failure",
    started_at: "2026-01-03T08:00:00Z",
    completed_at: "2026-01-03T08:05:00Z",
    steps: [{ name, conclusion: "failure" }],
  };
}

test("summarizes job groups and links only matching reports from this attempt", async () => {
  const calls = [];
  const report = await fullReport(env, async (url, options) => {
    calls.push(url);
    assert.equal(options.headers.Authorization, "Bearer " + env.GH_TOKEN);
    const jobs = [
      shard(1, "Run browser tests"),
      shard(2, "Run browser tests"),
      shard(3, "Install Chromium"),
      { id: 4, name: "verify-backend", conclusion: "cancelled" },
      { id: 5, name: "demo:fixture:integration", conclusion: "skipped" },
      { id: 6, name: "browser-e2e", conclusion: "failure" },
    ];
    const artifacts = [
      {
        id: 42,
        name: "browser-e2e-report-1",
        created_at: "2026-01-03T08:04:00Z",
      },
      { id: 43, name: "browser-e2e-report-2", expired: true },
      {
        id: 44,
        name: "browser-e2e-report-3",
        created_at: "2026-01-01T08:04:00Z",
      },
    ];
    return Response.json(url.includes("/jobs?") ? { jobs } : { artifacts });
  });
  const api = env.GITHUB_API_URL + "/repos/owner/repo/actions/runs/100";
  assert.deepEqual(calls.sort(), [
    api + "/artifacts?per_page=100",
    api + "/attempts/2/jobs?per_page=100",
  ]);
  assert.match(report, /1\/4 groups passed/);
  assert.match(report, /1 failed .*1 cancelled .*1 skipped/);
  assert.equal(report.split("Run browser tests").length, 2);
  assert.match(report, /Install Chromium/);
  assert.match(report, /job\/1\).*artifacts\/42\).*job\/2\)/);
  assert.match(report, /job\/4\)/);
  assert.match(report, /job\/5\)/);
  assert.doesNotMatch(report, /artifacts\/4[34]|job\/6|private-value/);
});

test("uses dependency results even if GitHub returns an error", async () => {
  const report = await fullReport(env, async () => {
    throw new Error(env.GH_TOKEN);
  });
  assert.match(report, /github\.com\/owner\/repo\/actions\/runs\/100/);
  assert.ok(report.includes(env.GITHUB_SHA));
  assert.match(report, /browser-e2e-shard/);
  assert.match(report, /verify-backend/);
  assert.match(report, /demo-fixture-integration/);
  assert.doesNotMatch(report, /private-value/);
});

test("keeps safe log links if artifacts are unavailable", async () => {
  const badName = "Install\n| [forged](https://bad.example) <img>";
  const report = await fullReport(env, async (url) =>
    url.includes("/jobs?")
      ? Response.json({ jobs: [shard(1, badName)] })
      : new Response(env.GH_TOKEN, { status: 403 }),
  );
  assert.match(report, /job\/1\)/);
  assert.doesNotMatch(report, /\[forged\]|<img>|private-value|Install\n/);
});

test("a successful run needs no API calls and an empty summary cannot pass", async () => {
  let calls = 0;
  const noApi = async () => {
    calls++;
  };
  const NEEDS = JSON.stringify({ docker: { result: "success" } });
  assert.match(
    await fullReport({ ...env, NEEDS }, noApi),
    /1\/1 groups passed/,
  );
  assert.match(await fullReport({ ...env, NEEDS: "{}" }, noApi), /incomplete/i);
  assert.equal(calls, 0);
});
