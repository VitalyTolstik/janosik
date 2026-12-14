# Documentation edition 1.0

The [bilingual site](https://github.com/VitalyTolstik/janosik-site) publishes the first edition of the user and administrator guides. [The snapshot manifest](https://github.com/VitalyTolstik/janosik-site/blob/main/product.json) identifies the exact product revision used for the API contract and assets.

## What changed

| Area | Finding and resolution | How to check |
| --- | --- | --- |
| Getting started | **Fixed.** The [README](../README.md) links to the install instructions, MCP server and skill. The installer uses a matching release tag for Compose and the application image. | Compare the release tag with the installer, Compose file and [installation guide](SELF-HOSTING.md). Use the same release for the image and configuration. |
| Board workflow | **Fixed.** The guides now cover short links, saved views, epics, subtasks, workflow conditions and right-side panels. The four views have localized examples. | Open `user-guide/navigation/`, `user-guide/epics/` and `user-guide/views/` in both locales. |
| Agents | **Fixed.** The AI agents section covers MCP setup and skill installation. The walkthrough follows one task through scoped access, a claim, evidence, approval, application and inspection. The rollback guide shows a successful reversal and a later edit that blocks it. | Compare `user-guide/agent-practice/` and `user-guide/agents/` with the [skill](../skills/janosik/SKILL.md) and its [references](../skills/janosik/references/). The [catalog test](../mcp/src/catalog.test.ts) checks all 94 registered tools against the [MCP reference](../mcp/README.md). |
| Master console | **Fixed.** The guide distinguishes master roles, board roles, diagnostic requests and object history. Screens use disposable accounts and boards. | Follow `admin/` and `admin/monitoring/` with an operator or owner. Search for the response request ID and check the operation, object and result. |
| Operations | **Fixed.** The upgrade checklist links to backup, restoration and post-upgrade validation. Backups include the database, uploads and all journal segments. | Compare `upgrade-checklist/` with the [operator runbook](runbooks.md) and the [Compose configuration](../docker-compose.yml). |
| API and assets | **Verified.** The site imports seven verified files from the product checkout. The [OpenAPI contract](../contracts/openapi.yaml) validates with 112 operations. The snapshot check covers 80 audit actions in each locale. | Run `npm run openapi:check`, `npm run docs:export -- <new-directory>` and the site's `npm run verify:snapshot`. Compare the two manifests' `sha256` maps. |
| Discovery and media | **Verified.** Both languages have 30 pages. Internal links, anchors, search, localized navigation, sitemap and metadata are covered by the site tests. The [video workspace](../video/README.md) contains the editable English and Russian demo sources. | Follow the [website verification steps](https://github.com/VitalyTolstik/janosik-site#run-locally). Run `npm run test:film -w video` before replacing a film. |

## Checks for the release candidate

- **Deferred until the release build exists.** Repeat the clean install, upgrade and restore drill with the exact release image, Compose file and matching MCP package. Compare the packaged environment defaults, request limits, navigation and screenshots with the guides before publishing the release notes.
- **Deferred until publication.** Verify the final HTTPS origin, optional `DOCS_BASE_URL` links and language selection on the deployed host. Leaving that value empty hides production help links.
- **Deferred until evidence is available.** Keep performance figures and personal portfolio claims out of the product guides. Review any proposed numbers against the recorded benchmark and environment before using them.

The site uses the published API contract for reference. A successful build or a passing link crawl alone cannot verify a production migration, every runtime option or every private integration.
