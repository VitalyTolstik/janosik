#!/usr/bin/env bash
# Build the control revision on the candidate's builder, without publishing.
set -euo pipefail
revision=$1
[[ $revision =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a full reference SHA" >&2; exit 1; }
if ! git cat-file -e "$revision^{commit}" 2>/dev/null; then
  git fetch --no-tags --depth=1 origin "$revision"
fi
version=$(git show "$revision:package.json" | node -p 'JSON.parse(require("fs").readFileSync(0)).version')
git archive "$revision" | docker buildx build --load \
  --build-arg "GIT_COMMIT=$revision" --build-arg "APP_VERSION=$version" \
  --tag "janosik-perf-reference:$revision" -
docker run --rm --network none --entrypoint node "janosik-perf-reference:$revision" \
  -e 'require("node:assert/strict").equal(process.env.GIT_COMMIT, process.argv[1])' "$revision"
