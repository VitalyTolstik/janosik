import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

/**
 * TASK-200.12 deployment checks. These are deliberately cheap and hermetic:
 * `docker compose config` renders YAML from a temporary env file built from
 * `.env.example` (never the host's `.env`), and the nginx/Caddy syntax probes
 * run pinned images only when they are already present.
 *
 *   node --test scripts/deploy/scale.test.mjs
 *
 * Prepare the syntax images once:
 *   docker pull nginx:1.27-alpine && docker pull caddy:2-alpine
 *   docker pull node:24-alpine
 */

const root = path.resolve(import.meta.dirname, "..", "..");
const baseFile = path.join(root, "docker-compose.yml");
const scaleFile = path.join(root, "docker-compose.scale.yml");
const baseArgs = ["-f", baseFile];
const scaleArgs = [...baseArgs, "-f", scaleFile];
const e2eArgs = [
  ...baseArgs,
  "-f",
  path.join(root, "e2e/docker-compose.e2e.yml"),
];
const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "janosik-deploy-"));
process.on("exit", () => rmSync(tmpRoot, { recursive: true, force: true }));

const docker =
  spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status ===
  0;
const dockerDaemon =
  spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

test("the maintenance probe requires Retry-After 60 on every writer route", (t) => {
  if (spawnSync("sh", ["-c", "exit 0"]).error?.code === "ENOENT") {
    t.skip("POSIX shell unavailable");
    return;
  }
  const script = readFileSync(
    path.join(root, "deploy/board-prefix-reservation/check-maintenance.sh"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const fakeCurl = [
    "curl() {",
    "  for url do :; done",
    "  header='rETRY-aFTER: 60'",
    '  if [ "$url" = "$BAD_ROUTE" ]; then header=$BAD_HEADER; fi',
    "  printf 'HTTP/1.1 503 Service Unavailable\\r\\n%b\\r\\n\\r\\n' \"$header\"",
    String.raw`  printf '{"code":"board_prefix_reservation_in_progress"}\n503'`,
    "}",
  ].join("\n");
  const origin = "https://app.example.test";
  const mcp = "https://mcp.example.test/mcp";
  const probe = (route = "", header = "") =>
    spawnSync("sh", ["-s", "--", origin, mcp], {
      input: fakeCurl + "\n" + script,
      encoding: "utf8",
      env: { ...process.env, BAD_ROUTE: route, BAD_HEADER: header },
    });
  const valid = probe();
  assert.equal(valid.status, 0, valid.stderr);
  for (const [route, header] of [
    [origin + "/api/v1/boards", "Retry-After: 5"],
    [origin + "/api/v1/boards/import", "Retry-After: 600"],
    [origin + "/api/v1/admin/boards", ""],
    [mcp, "Retry-After: 60\\r\\nRetry-After: 5"],
  ]) {
    const invalid = probe(route, header);
    assert.equal(invalid.status, 1, route);
    assert.ok(invalid.stderr.includes(route), invalid.stderr);
  }
});

let envCounter = 0;

/**
 * A temporary env file built from the shipped `.env.example`. Only the JWT
 * secret is filled in (the example intentionally leaves it empty), so this is
 * exactly what a fresh self-hoster has before editing secrets.
 */
function stockEnvFile(extra = {}) {
  const lines = readFileSync(path.join(root, ".env.example"), "utf8")
    .split("\n")
    .filter((line) => !/^JWT_SECRET=/.test(line));
  lines.push(`JWT_SECRET=${"0".repeat(63)}f`);
  for (const [key, value] of Object.entries(extra)) {
    lines.push(`${key}=${value}`);
  }
  envCounter += 1;
  const file = path.join(tmpRoot, `env-${envCounter}.env`);
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

function composeConfig(args, extraEnv = {}) {
  const envFile = stockEnvFile(extraEnv);
  const cleanEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    DOCKER_HOST: process.env.DOCKER_HOST,
    TMPDIR: process.env.TMPDIR,
  };
  const out = execFileSync(
    "docker",
    ["compose", "--env-file", envFile, ...args, "config", "--format", "json"],
    {
      cwd: root,
      env: Object.fromEntries(
        Object.entries(cleanEnv).filter(([, value]) => value !== undefined),
      ),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return JSON.parse(out);
}

function publishedPorts(config) {
  return Object.values(config.services).flatMap((service) =>
    (service.ports ?? []).map((port) => `${port.published ?? ""}`),
  );
}

test(
  "stock single-replica compose keeps the direct app port and TRUST_PROXY=0",
  { skip: !docker },
  () => {
    const config = composeConfig(baseArgs, { PORT: "3000" });
    assert.deepEqual(Object.keys(config.services).sort(), [
      "app",
      "log-journal",
      "postgres",
      "redis",
    ]);
    assert.equal(config.services.app.ports[0].published, "3000");
    assert.equal(config.services.app.ports[0].target, 3000);
    assert.equal(
      config.services.app.environment.REDIS_URL,
      "redis://redis:6379",
    );
    assert.equal(config.services.app.environment.TRUST_PROXY, "0");
    const app = config.services.app;
    assert.equal(app.environment.STATIC_DIR, "/app/public");
    assert.equal(app.environment.UI_BASE, "/app/");
    assert.equal(app.environment.SITE_DIR, undefined);
    assert.match(app.healthcheck.test.join(" "), /api\/v1\/health\/ready/);
    assert.match(app.healthcheck.test.join(" "), /\/app\//);
    assert.match(app.healthcheck.test.join(" "), /redirect:\s*['"]manual['"]/);
  },
);

test(
  "log journal is private, persistent and independent of API startup",
  { skip: !docker },
  () => {
    const config = composeConfig([...baseArgs, "--profile", "mcp"]);
    const journal = config.services["log-journal"];
    assert.equal((journal.ports ?? []).length, 0);
    assert.equal(config.networks.journal.internal, true);
    assert.deepEqual(Object.keys(journal.networks), ["journal"]);
    assert.deepEqual(Object.keys(config.services.app.networks).sort(), [
      "default",
      "journal",
    ]);
    assert.deepEqual(Object.keys(config.services.mcp.networks).sort(), [
      "default",
      "journal",
    ]);
    assert.equal(config.services.app.depends_on["log-journal"], undefined);
    assert.equal(journal.volumes[0].source, "janosik-journal");
    assert.equal(journal.volumes[0].target, "/data/journal");
    assert.equal(journal.read_only, true);
    assert.equal(journal.user, "node");
    assert.equal(journal.logging.driver, "local");
  },
);

test(
  "the e2e app and journal use the same local build or prebuilt CI image",
  { skip: !docker },
  () => {
    const localImage = "janosik-e2e-local:local-run";
    const prebuiltImage = "janosik-e2e-local:ci-123-browser-3";
    const local = composeConfig(e2eArgs, {
      JANOSIK_IMAGE: "janosik-e2e-local",
      JANOSIK_TAG: "local-run",
    }).services;
    const ci = composeConfig(e2eArgs, {
      E2E_IMAGE: prebuiltImage,
      E2E_PULL_POLICY: "never",
    }).services;
    assert.equal(local.app.image, localImage);
    assert.equal(local.app.pull_policy, "build");
    assert.equal(local["log-journal"].image, localImage);
    assert.equal(local["log-journal"].pull_policy, "never");
    assert.equal(ci.app.image, prebuiltImage);
    assert.equal(ci.app.pull_policy, "never");
    assert.equal(ci["log-journal"].image, prebuiltImage);
    assert.equal(ci["log-journal"].pull_policy, "never");
  },
);

test(
  "API_REPLICAS does not affect the base single-container stack",
  { skip: !docker },
  () => {
    const config = composeConfig(baseArgs, { API_REPLICAS: "4" });
    assert.equal(Object.keys(config.services).length, 4);
    assert.equal(config.services.app.deploy, undefined);
    assert.equal(config.services.app.ports[0].published, "3000");
  },
);

test(
  "3-replica overlay: proxy is public, app replicates on the internal net",
  { skip: !docker },
  () => {
    const config = composeConfig(scaleArgs, {
      API_REPLICAS: "3",
      PORT: "3000",
    });
    assert.deepEqual(Object.keys(config.services).sort(), [
      "app",
      "log-journal",
      "migrate",
      "postgres",
      "proxy",
      "redis",
    ]);

    const app = config.services.app;
    assert.equal(app.deploy.replicas, 3);
    assert.equal(
      (app.ports ?? []).length,
      0,
      "app must not publish a host port",
    );
    assert.equal(app.environment.MIGRATE_ON_BOOT, "false");
    assert.equal(app.environment.TRUST_PROXY, "1");
    assert.equal(app.environment.DB_CONNECTION_LIMIT, "10");
    assert.equal(app.environment.REDIS_URL, "redis://redis:6379");
    assert.match(app.environment.NODE_OPTIONS, /max-old-space-size=768/);
    assert.equal(app.ulimits.nofile.soft, 65536);
    assert.equal(app.ulimits.nofile.hard, 65536);
    assert.equal(app.stop_grace_period, "45s");
    assert.match(
      String(app.deploy.resources.limits.memory),
      /1536M|1610612736/,
    );
    assert.match(app.healthcheck.test.join(" "), /api\/v1\/health\/ready/);
    assert.match(app.healthcheck.test.join(" "), /\/app\//);
    assert.equal(
      app.depends_on.migrate.condition,
      "service_completed_successfully",
    );
    assert.equal(app.depends_on.postgres.condition, "service_healthy");

    const migrate = config.services.migrate;
    assert.equal(migrate.restart, "no");
    assert.equal(migrate.environment.MIGRATE_ONLY, "true");
    assert.match(migrate.environment.DATABASE_URL, /@postgres:5432\/janosik$/);

    const proxy = config.services.proxy;
    assert.equal(proxy.ports[0].published, "3000");
    assert.equal(proxy.ports[0].target, 8080);
    assert.equal(proxy.depends_on.app.condition, "service_healthy");
    assert.equal(proxy.depends_on["log-journal"].condition, "service_started");
    assert.deepEqual(Object.keys(proxy.networks).sort(), [
      "default",
      "journal-proxy",
    ]);
    assert.equal(config.networks["journal-proxy"].internal, true);
    assert.deepEqual(
      config.services["log-journal"].networks["journal-proxy"].aliases,
      ["journal-proxy-ingress"],
    );
    assert.equal(app.networks["journal-proxy"], undefined);
    assert.equal(migrate.networks["journal-proxy"], undefined);
    assert.match(proxy.healthcheck.test.join(" "), /healthz/);
    assert.equal(proxy.ulimits.nofile.soft, 131072);
    assert.equal(proxy.ulimits.nofile.hard, 131072);
    assert.match(
      String(proxy.deploy.resources.limits.memory),
      /512M|536870912/,
    );

    assert.deepEqual(
      publishedPorts(config).filter((port) => port !== ""),
      ["3000"],
    );
    for (const service of Object.values(config.services)) {
      assert.equal(
        service.container_name,
        undefined,
        "container_name would collide when replicas scale",
      );
    }
  },
);

test("4-replica overlay is a valid production shape", { skip: !docker }, () => {
  const config = composeConfig(scaleArgs, { API_REPLICAS: "4" });
  assert.equal(config.services.app.deploy.replicas, 4);
  assert.equal((config.services.app.ports ?? []).length, 0);
});

test(
  "proxy limits are configurable for the larger profile",
  { skip: !docker },
  () => {
    const config = composeConfig(scaleArgs, {
      API_REPLICAS: "4",
      PROXY_CPUS: "1.0",
      PROXY_MEMORY_LIMIT: "1G",
      PROXY_NOFILE: "131072",
    });
    const proxy = config.services.proxy;
    assert.equal(String(proxy.deploy.resources.limits.cpus), "1");
    assert.match(String(proxy.deploy.resources.limits.memory), /1G|1073741824/);
    assert.equal(proxy.ulimits.nofile.soft, 131072);
  },
);

test(
  "one replica behind the proxy is a valid rollback shape",
  { skip: !docker },
  () => {
    const config = composeConfig(scaleArgs, { API_REPLICAS: "1" });
    assert.equal(config.services.app.deploy.replicas, 1);
    assert.equal((config.services.app.ports ?? []).length, 0);
    assert.equal(config.services.proxy.ports[0].published, "3000");
  },
);

test("nginx main config raises the stream/file-descriptor ceiling", () => {
  const main = readFileSync(
    path.join(root, "deploy", "scale", "nginx-main.conf"),
    "utf8",
  );
  assert.match(main, /worker_processes 4;/);
  assert.match(main, /worker_rlimit_nofile 131072;/);
  assert.match(main, /worker_connections 65536;/);
  assert.match(main, /send_timeout 120s;/);
  assert.match(main, /include \/etc\/nginx\/conf\.d\/\*\.conf;/);
});

test("nginx proxy config: SSE, normal API timeouts, retries, uploads", () => {
  const nginx = readFileSync(
    path.join(root, "deploy", "scale", "nginx.conf"),
    "utf8",
  );
  assert.match(nginx, /upstream janosik_api\s*\{[^}]*zone janosik_api 64k;/s);
  assert.match(nginx, /server app:3000 max_fails=3 fail_timeout=10s;/);
  assert.match(nginx, /keepalive 64;/);
  assert.match(nginx, /gzip on;/);
  assert.match(nginx, /location ~ \^\/api\/v1\//);
  assert.match(nginx, /proxy_buffering off;/);
  assert.match(
    nginx,
    /events\/\?\$ \{[\s\S]*?send_timeout 3600s;/,
    "the SSE location needs a downstream send_timeout above the keep-alive jitter",
  );
  assert.match(nginx, /proxy_read_timeout 3600s;/);
  assert.match(nginx, /proxy_send_timeout 3600s;/);
  assert.match(nginx, /proxy_read_timeout 90s;/);
  assert.match(nginx, /proxy_read_timeout 60s;/);
  assert.match(nginx, /client_max_body_size 30m;/);
  assert.match(nginx, /proxy_cache_path .*janosik_static/s);
  assert.match(nginx, /proxy_cache janosik_static;/);
  assert.match(nginx, /location = \/healthz/);
  assert.match(nginx, /proxy_next_upstream_tries 0;/);
  assert.doesNotMatch(nginx, /proxy_next_upstream_tries 2;/);
  assert.match(nginx, /users\/\(\?:me\|\[\^\/\]\+\)\/avatar/);
  assert.match(nginx, /boards\/import/);
  assert.match(
    nginx,
    /attachments\/\[\^\/\]\+\/\(\?:content\|thumbnail\|poster\)/,
  );
  assert.match(nginx, /client_body_timeout 3600s;/);
  assert.match(nginx, /proxy_pass http:\/\/janosik_api;/);
  assert.doesNotMatch(nginx, /ip_hash|sticky\s+on/);
});

test("Caddy proxy config: SSE handle, retries, health and normal timeout", () => {
  const caddy = readFileSync(
    path.join(root, "deploy", "scale", "Caddyfile"),
    "utf8",
  );
  assert.match(caddy, /@sse path \/api\/v1\/boards\/\*\/events\* /);
  assert.match(caddy, /lb_policy round_robin/);
  assert.match(caddy, /lb_try_duration 10s/);
  assert.match(caddy, /fail_duration 30s/);
  assert.match(caddy, /max_fails 3/);
  assert.match(caddy, /flush_interval -1/);
  assert.match(caddy, /read_timeout 3600s/);
  assert.match(caddy, /read_timeout 90s/);
  assert.match(caddy, /handle \/healthz/);
  assert.match(caddy, /rewrite \* \/api\/v1\/health\/ready/);
  assert.match(caddy, /encode @static gzip/);
});

test(
  "the overlay has no duplicate published host ports",
  { skip: !docker },
  () => {
    const config = composeConfig(scaleArgs, { API_REPLICAS: "2" });
    const hostPorts = publishedPorts(config).filter((port) => port !== "");
    assert.equal(new Set(hostPorts).size, hostPorts.length);
  },
);

test("rollout never forces a stale --scale value", () => {
  const rollout = readFileSync(
    path.join(root, "deploy", "scale", "rollout.sh"),
    "utf8",
  );
  assert.doesNotMatch(rollout, /up -d[^\n]*--scale/);
  assert.match(rollout, /up -d --no-deps proxy --wait/);
  assert.match(rollout, /API_REPLICAS/);
  assert.match(rollout, /short API gap is possible/);
});

test(
  "rollout rejects a replica count outside the supported range",
  { skip: process.platform === "win32" },
  () => {
    const result = spawnSync(
      "bash",
      [path.join(root, "deploy", "scale", "rollout.sh")],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          API_REPLICAS: "5",
        },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /2-4 for production/);
  },
);

test("SSE query strings are preserved by both proxies", () => {
  const nginx = readFileSync(
    path.join(root, "deploy", "scale", "nginx.conf"),
    "utf8",
  );
  // No URI part after the upstream name and no rewrite in the events location.
  assert.match(
    nginx,
    /events\/\?\$ \{[\s\S]*?proxy_pass http:\/\/janosik_api;/,
  );
  assert.doesNotMatch(
    nginx,
    /events\/\?\$ \{[\s\S]*?rewrite\s/,
    "an SSE rewrite would drop ?since=",
  );
  const caddy = readFileSync(
    path.join(root, "deploy", "scale", "Caddyfile"),
    "utf8",
  );
  assert.doesNotMatch(
    caddy.split("handle @sse {")[1].split("# Uploads,")[0],
    /rewrite /,
    "an SSE rewrite would drop ?since=",
  );
});

function fakeEntrypoint(name, mode) {
  const bin = path.join(tmpRoot, `bin-${name}`);
  mkdirSync(bin, { recursive: true });
  const calls = path.join(bin, "calls");
  for (const name of ["npx", "node"]) {
    const file = path.join(bin, name);
    writeFileSync(
      file,
      `#!/bin/sh\nprintf '%s %s\\n' '${name}' "$*" >> "$CALLS"\n`,
    );
    chmodSync(file, 0o755);
  }
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: process.env.HOME,
    CALLS: calls,
    DATABASE_URL: "postgresql://janosik:secret@postgres:5432/janosik",
    JWT_SECRET: "0".repeat(63) + "f",
    UPLOAD_DIR: path.join(bin, "uploads"),
    ALLOW_REGISTRATION: "false",
    ...mode,
  };
  const result = spawnSync("sh", [path.join(root, "docker-entrypoint.sh")], {
    env,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return { calls: readFileSync(calls, "utf8"), stdout: result.stdout };
}

test(
  "entrypoint applies migrations on boot, or only as the one-shot job",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  () => {
    const normal = fakeEntrypoint("normal", {});
    assert.match(
      normal.calls,
      /node \/app\/node_modules\/\.bin\/prisma migrate deploy/,
    );
    assert.match(normal.calls, /node dist\/main\.js/);

    const replica = fakeEntrypoint("replica", { MIGRATE_ON_BOOT: "false" });
    assert.doesNotMatch(replica.calls, /prisma migrate deploy/);
    assert.match(replica.calls, /node dist\/main\.js/);

    const job = fakeEntrypoint("job", { MIGRATE_ONLY: "true" });
    assert.match(
      job.calls,
      /node \/app\/node_modules\/\.bin\/prisma migrate deploy/,
    );
    assert.doesNotMatch(job.calls, /node dist\/main\.js/);
    assert.match(job.stdout, /one-shot job/);
  },
);

test(
  "nginx accepts the full pinned main config",
  { skip: !docker || !dockerDaemon },
  () => {
    const image = "nginx:1.27-alpine";
    if (
      spawnSync("docker", ["image", "inspect", image], { encoding: "utf8" })
        .status !== 0
    ) {
      console.log(`skip: ${image} not present (docker pull ${image})`);
      return;
    }
    execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--add-host",
        "app:127.0.0.1",
        "--add-host",
        "journal-proxy-ingress:127.0.0.1",
        "-v",
        `${path.join(root, "deploy", "scale", "nginx-main.conf")}:/etc/nginx/nginx.conf:ro`,
        "-v",
        `${path.join(root, "deploy", "scale", "nginx.conf")}:/etc/nginx/conf.d/default.conf:ro`,
        image,
        "nginx",
        "-t",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  },
);

test(
  "Caddy accepts the proxy config",
  { skip: !docker || !dockerDaemon },
  () => {
    const image = "caddy:2-alpine";
    if (
      spawnSync("docker", ["image", "inspect", image], { encoding: "utf8" })
        .status !== 0
    ) {
      console.log(`skip: ${image} not present (docker pull ${image})`);
      return;
    }
    execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--add-host",
        "app:127.0.0.1",
        "--add-host",
        "journal-proxy-ingress:127.0.0.1",
        "-v",
        `${path.join(root, "deploy", "scale", "Caddyfile")}:/etc/caddy/Caddyfile:ro`,
        image,
        "caddy",
        "validate",
        "--config",
        "/etc/caddy/Caddyfile",
        "--adapter",
        "caddyfile",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  },
);

test("every gateway CSP allows its localized recovery script", () => {
  const proxies = [
    "deploy/nginx.conf",
    "deploy/scale/nginx.conf",
    "deploy/scale/Caddyfile",
  ].map((file) => readFileSync(path.join(root, file), "utf8"));

  for (const file of ["gateway.html", "gateway-ru.html"]) {
    const html = readFileSync(path.join(root, "deploy/errors", file), "utf8");
    const script = /<script>([\s\S]+?)<\/script>/i.exec(html)?.[1];
    assert.ok(script, file);
    assert.doesNotMatch(html, /support-code|clipboard|http\.request\.uuid/i);
    assert.match(html, /class="retry"/);
    const digest = createHash("sha256").update(script).digest("base64");
    for (const proxy of proxies) {
      assert.ok(proxy.includes(`script-src 'sha256-${digest}'`), file);
    }
  }
});

for (const variant of ["nginx", "caddy", "static"]) {
  test(
    "journal matches responses through " + variant,
    { skip: !dockerDaemon },
    (t) => {
      const image =
        variant === "caddy" ? "caddy:2-alpine" : "nginx:1.27-alpine";
      const probe = "node:24-alpine";
      if (
        spawnSync("docker", ["image", "inspect", image, probe], {
          stdio: "ignore",
        }).status !== 0
      )
        return t.skip("Missing local probe or proxy image");
      const mount = (source, target) => [
        "-v",
        path.join(root, source) + ":" + target + ":ro",
      ];
      const config =
        variant === "caddy"
          ? [...mount("deploy/scale/Caddyfile", "/etc/caddy/Caddyfile"), image]
          : variant === "nginx"
            ? [
                ...mount(
                  "deploy/scale/nginx-main.conf",
                  "/etc/nginx/nginx.conf",
                ),
                ...mount(
                  "deploy/scale/nginx.conf",
                  "/etc/nginx/conf.d/default.conf",
                ),
                image,
              ]
            : [
                ...mount("deploy/nginx.conf", "/etc/nginx/conf.d/default.conf"),
                image,
                "sh",
                "-ec",
                `
          echo 'map $uri $janosik_csp { default "default-src self"; }
                map $uri $janosik_share_csp { default "default-src self"; }' > /etc/nginx/janosik-csp.conf
          cd /usr/share/nginx
          mkdir -p html-app/assets
          echo shell > html-app/index.html
          echo worker > html-app/sw.js
          echo '{}' > html-app/manifest.webmanifest
          echo '{}' > html-app/version.json
          echo js > html-app/assets/main.js
          echo image > html-app/assets/icon.png
          exec nginx -g 'daemon off;'
        `,
              ];
      const command = (...args) =>
        execFileSync("docker", args, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30000,
        }).trim();
      const id = command(
        "run",
        "-d",
        "--network",
        "none",
        "--add-host",
        "app:127.0.0.1",
        "--add-host",
        "journal-proxy-ingress:127.0.0.1",
        ...mount("deploy/errors", "/etc/janosik-errors"),
        ...config,
      );
      try {
        const runProbe = (...args) =>
          command(
            "run",
            "--rm",
            "--network",
            "container:" + id,
            ...mount("scripts/deploy/proxy-probe.mjs", "/probe/probe.mjs"),
            ...mount("log-journal/proxy.mjs", "/probe/proxy.mjs"),
            probe,
            "node",
            "/probe/probe.mjs",
            variant,
            ...args,
          );
        runProbe();
        // The fake app has exited. Simulate a missing shell for static nginx too.
        if (variant === "static")
          command("exec", id, "rm", "/usr/share/nginx/html-app/index.html");
        runProbe("offline");
        assert.doesNotMatch(
          command("logs", id),
          /private|X-Test|query=|\/api\/v1/i,
        );
      } finally {
        command("rm", "-f", id);
      }
    },
  );
}

test("bootstrap logs migration attempts and refuses arbitrary boot metadata", () => {
  const read = (code, bootId) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          path.join(root, "log-journal/boot.mjs"),
          code,
          "2",
          String(Math.floor(Date.now() / 1000) - 3),
        ],
        {
          encoding: "utf8",
          env: { JANOSIK_BOOT_ID: bootId, GIT_COMMIT: "private" },
        },
      ),
    );
  const bootId = "077e05dc-937a-4879-9b96-b7e21c96237f";
  const retry = read("migrations_retry", bootId);
  const completed = read("migrations_completed", bootId);
  assert.equal(retry.context.bootId, bootId);
  assert.equal(retry.context.attempt, 2);
  assert.equal(retry.context.delayMs, 3000);
  assert.equal(retry.context.dependency, "migration");
  assert.ok(completed.durationMs >= 3000);
  assert.notEqual(retry.requestId, completed.requestId);
  assert.equal(read("indexes_failed", bootId).context.dependency, "index");
  const early = read("api_start_failed", "private");
  assert.equal(early.level, "error");
  assert.doesNotMatch(JSON.stringify(early), /private/);
});
