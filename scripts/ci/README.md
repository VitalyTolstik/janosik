# CI responsibilities

The product workflow classifies PRs with the classifier on the **base**
revision. It compares the merge commit against its first parent, with
rename detection disabled. Missing history, a missing classifier or an
error selects the full workflow. The extraction changes product and CI
files, so it selects the full workflow even with the previous classifier.
Only subsequent PRs editing Markdown exclusively below `docs/` take the
short path. Pushes, tags, scheduled and manual runs always take the full
path. `node --test scripts/ci/*.test.mjs` exercises both revisions and
the release conditions without publishing.

The required status names stay `verify`, `browser-e2e` and
`browser-e2e-admin`. For manuals, `verify-static` still checks formatting,
the export for the separate docs repository, OpenAPI and CI contracts.
The browser statuses then require their underlying jobs to be skipped.
For product changes the aggregates require every applicable job to pass.
Scheduled runs additionally disable retries and check quarantined cases
separately. Website builds, Pagefind and browser checks belong to the
standalone site workflow.

On product changes, `verify-static` builds the standalone UI under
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

| Tag | First write | Required jobs | Next step |
| --- | --- | --- | --- |
| `v*` | `publish-images` pushes architecture images | `verify`, `browser-e2e`, `browser-e2e-admin`, `security-contract`, `deploy-config`, `docker` | `publish` waits for both architecture builds before publishing manifests |
| `mcp-v*` | `mcp-publish` uploads the npm package | `verify`, `browser-e2e`, `browser-e2e-admin`, `security-contract`, `deploy-config` | The MCP Registry references the published npm version |

`verify-static` checks the product version and release tag. The MCP job
checks its own tag against the npm package before publishing. Release candidates
such as `mcp-v1.2.3-rc.1` use the npm `next` tag and leave `latest` unchanged. The native
Docker smoke builds apply to container releases. Generating marketing
videos, the optional demo fixture and the nightly quarantine run are
independent of registry publication.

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
