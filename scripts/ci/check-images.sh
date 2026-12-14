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
done

docker run --rm --network none --entrypoint node "$app_image" -e '
  const assert = require("node:assert/strict");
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
