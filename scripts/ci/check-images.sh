#!/usr/bin/env bash
# Inspect the actual release builds without starting any product service.
set -euo pipefail

app_image=${1:?expected app image}
gateway_image=${2:?expected MCP gateway image}
commit=${3:?expected build commit}
product=$(node -p 'require("./package.json").version')
mcp=$(node -p 'require("./mcp/package.json").version')

for image in "$app_image" "$gateway_image"; do
  version=$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$image")
  revision=$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")
  if [[ "$revision" != "$commit" ]]; then
    echo "$image has revision label $revision, expected $commit" >&2
    exit 1
  fi
  if [[ "$version" != "$product" ]]; then
    echo "$image has version label $version, expected $product" >&2
    exit 1
  fi
  docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}} {{.Size}} bytes' "$image"
  # Runtime images ship Node without the package managers from the build stage.
  docker run --rm --network none --read-only --user node --entrypoint node "$image" -e '
    const { existsSync } = require("node:fs");
    const assert = require("node:assert/strict");
    const { execFileSync } = require("node:child_process");
    console.log("Node", process.version, process.arch);
    console.log(execFileSync("dpkg-query", ["-W", "zlib1g", "libc6", "libstdc++6"], { encoding: "utf8" }).trim());
    assert.equal(process.getuid(), 1000);
    assert.equal(process.getgid(), 1000);
    for (const path of ["lib/node_modules/npm", "bin/npm", "bin/npx", "bin/yarn", "bin/corepack"]) {
      assert.ok(!existsSync("/usr/local/" + path), "Unexpected runtime dependency: " + path);
    }
  '
done

docker run --rm --network none --read-only --user node --entrypoint node "$app_image" -e '
  const assert = require("node:assert/strict");
  const { execFileSync } = require("node:child_process");
  console.log("Prisma client", require("@prisma/client/package.json").version);
  console.log(execFileSync("openssl", ["version"], { encoding: "utf8" }).trim());
  const { existsSync } = require("node:fs");
  const ffmpeg = require("ffmpeg-static");
  assert.equal(ffmpeg, "/usr/bin/ffmpeg");
  assert.ok(!existsSync("/app/node_modules/ffmpeg-static/ffmpeg"), "Unexpected bundled FFmpeg binary");
  assert.match(execFileSync("dpkg-query", ["-S", ffmpeg], { encoding: "utf8" }), /^ffmpeg: /);
  console.log(execFileSync(ffmpeg, ["-version"], { encoding: "utf8" }).split("\n")[0]);
  const help = execFileSync(process.execPath, ["scripts/admin-cli.cjs", "--help"], { encoding: "utf8" });
  assert.ok(help.includes("node scripts/admin-cli.cjs create"));
  const ui = require("/app/public/version.json");
  assert.equal(require("/app/backend/package.json").version, process.argv[1]);
  assert.equal(require("/app/backend/dist/common/server-version.js").SERVER_VERSION, process.argv[1]);
  assert.equal(ui.version, process.argv[1]);
  assert.equal(ui.commit, process.argv[2]);
  assert.equal(process.env.GIT_COMMIT, process.argv[2]);
  const {readFileSync} = require("node:fs");
  assert.match(ui.build, /^janosik-[a-f0-9]+$/, "Invalid version.json build id");
  assert.ok(
    readFileSync("/app/public/index.html", "utf8").includes(`<meta name="janosik-build" content="${ui.build}"`),
    "index.html build id differs from version.json",
  );
  assert.ok(
    readFileSync("/app/public/sw.js", "utf8").includes(`const CACHE_VERSION = "${ui.build}";`),
    "Service worker cache version differs from version.json",
  );
' "$product" "$commit"

# The published package can have a different version from its gateway image.
docker run --rm --network none --entrypoint node "$gateway_image" -e '
  require("node:assert/strict").equal(
    require("/app/mcp/package.json").version,
    process.argv[1],
  );
' "$mcp"
