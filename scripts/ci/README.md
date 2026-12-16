# CI responsibilities

[Fast checks](../../.github/workflows/pr-fast.yml) and [CodeQL](../../.github/workflows/codeql.yml) run in parallel. Pull requests must pass `pr-fast` and `analyze` on the current revision. A push to `main` runs the integration checks and CodeQL once. The browser matrix and native images stay in the [full workflow](../../.github/workflows/ci.yml).

## Pull requests

The runner takes [the classifier](./fast-scope.mjs) from the trusted first parent of the merge commit. The diff includes deletions and both sides of renames. Mixed changes combine their checks. Missing history, an unavailable classifier and unknown paths select every fast lane. A classifier error or an incomplete plan fails the aggregate.

| Change | Checks |
| --- | --- |
| Every PR | Lint, formatting, documentation export, OpenAPI, version and CI contracts, CodeQL |
| Product code | TypeScript, backend unit tests and the shared, brand, journal and MCP suites |
| UI and shared modules | Related Vitest files and directly edited tests. Missing imports or an empty selection trigger the full UI unit suite |
| Board commands and shared state | Selected server tests for commands, undo and card claims as appropriate |
| Permissions, sessions and collaboration | Focused PostgreSQL and Redis checks for agent approvals, API keys, events and public shares |
| Schema or runtime contracts | Migration tests or the isolated SDK and server consumer |
| Packaging, deployment or CI | Production builds and bundle limits for build changes, installer and proxy checks for deployment changes |

Manuals under `docs/`, the root README and its architecture assets can take the static path when changed alone. For a local preview, compare the proposed branch with its merge base.

```bash
git diff --no-renames --name-only -z origin/main...HEAD | node scripts/ci/fast-scope.mjs
node --test scripts/ci/*.test.mjs scripts/check-release-version.test.mjs
```

The `pr-fast` job runs even if a dependency fails. It verifies the complete list of results, including the jobs that the plan intentionally skipped. A cancellation or a missing required result blocks the merge.

## Full validation and morning triage

At 02:20 UTC the full workflow checks the latest revision of `main`. To test a branch before a high-risk merge, use `gh workflow run ci.yml --ref <branch>`. Both paths run all browser shards without retries, the separate quarantine suite, backend and UI coverage checks, the demo fixture, native Docker and MCP smoke tests on amd64 and arm64. The [performance workflow](../perf/README.md) runs separately at 03:00 UTC. Website checks belong to the site repository.

1. Open both scheduled runs and verify the SHA, attempt and completed jobs. Treat a missing or cancelled run as incomplete.
2. Use the full run summary to find the failed step, job logs and retained traces. Group common infrastructure failures before investigating individual scenarios.
3. Reproduce each failure on the same SHA with isolated data. Compare the last passing run and distinguish a product regression from a fixture, browser or runner issue.
4. Search the board for the same cause. Update the existing card or record one issue per cause, including an owner, impact, expected and actual behavior, a reproduction and the run link. Keep user data and secrets out of the report.
5. Add a regression test, verify the fix on its PR and check the next complete run. Re-run failed jobs for transient infrastructure failures only.

The full workflow builds the standalone UI under
`/app/` and packages the UI library separately. The packaging step sets
an unused API address so a leaked build-time setting fails the browser
test. Chromium opens both the standalone app and a clean project that
installs the archive. See the [UI consumer checks](../../tests/ui-consumer/README.md)
for local commands and the scope of the synthetic API.

## Publishing

Only a **tag push** can publish. Releases require an explicit successful
result from each job below. A missing, skipped, failed or cancelled required
job blocks the first registry write. Running a workflow by hand on a tag
does not publish.

Both release paths require `verify`, `browser-e2e`, `browser-e2e-admin`, `browser-e2e-quarantine`, `security-contract`, `demo-fixture-integration`, `deploy-config`, `docker`, `release-perf` and `release-codeql` on the tagged commit.

| Tag | First registry write | Follow-up |
| --- | --- | --- |
| `v*` | `publish-images` pushes architecture images | `publish` waits for both architecture builds before publishing manifests |
| `mcp-v*` | `mcp-publish` uploads the npm package | The MCP Registry references the published npm version |

The full static checks validate the product version and release tag. The MCP job checks its own tag against the npm package before publishing. Release candidates such as `mcp-v1.2.3-rc.1` use the npm `next` tag and leave `latest` unchanged. The optional marketing video render runs on product tags or with the manual `render_video` input. It has no publication permissions.

## Browser suite migration

Paths below are relative to each repository's `e2e/tests/` and omit
`.spec.ts`. Unchanged paths in the **Site** column are in the separate
site repository. Janosik tests use `E2E_INSTANCE_URL` for the API,
`E2E_APP_URL` for browser navigation and `E2E_MAIL_URL` for test email.
No product test requires a running site.

| Original | Site | Janosik |
| --- | --- | --- |
| docs/accessibility | Same path, skip link, focus and landmarks | — |
| docs/app-entry | — | app/auth/documentation checks the Help menu with and without a configured destination |
| docs/crawl | Same path, links and fragments in both locales | — |
| docs/links | Same path, inline links, previous and next | — |
| docs/locale | Same path, locale changes across sections | — |
| docs/mobile | Same path, mobile sidebar and search | — |
| docs/not-found | Same path, localized 404 and docs link | — |
| docs/pages | Same path, all translated pages | — |
| docs/render | Same path, code, tables, anchors and product snapshot version | — |
| docs/search | Same path, real Pagefind indexes, keyboard and bundle failure recovery | — |
| docs/sections | Same path, landing and sidebar | — |
| docs/seo | Same path, canonical links and social cards | — |
| docs/theme | Same path, persistence between docs and website | — |
| docs/transitions | Same path, site ↔ docs and optional outbound app links | app/deployment checks login in EN and RU |
| site/accessibility | Same path, keyboard and accessibility audit | — |
| site/analytics | Same path, CTA events, browser policy, optional provider and Do Not Track | — |
| site/app-cta | Same path, auth destinations or installation instructions | app/deployment checks login and registration in EN and RU |
| site/deployment | Same path, GET and HEAD redirects for docs and screens | app/deployment checks the product directory redirect |
| site/home | Same path, sections, calls to action and FAQ, plus site/demo checks playback | — |
| site/language | Same path, localized home and pricing pages | — |
| site/mobile | Same path, responsive navigation and CTA visibility | — |
| site/navigation | Same path, header, footer and browser history | — |
| site/not-found | Same path, localized missing pages | — |
| site/pricing | Same path, plans, links and FAQ | — |
| site/reduced-motion | Same path, posters and animation preferences | — |
| site/seo | Same path, metadata, sitemaps and public files | — |
| site/theme | Same path, theme selection and persistence | — |

`helpers/docs.ts` and `helpers/site.ts` moved to the site test package.
Each repository now owns a small `helpers/urls.ts`. The app and admin
fixtures remain in Janosik. The website CI runs with empty app settings
and with a reserved example origin. For a real two-origin integration
run use `E2E_INTEGRATION=1` in the site package with a disposable app
instance, as described in its `e2e/README.md`.
