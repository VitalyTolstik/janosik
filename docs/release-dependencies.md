# Release dependency review

Reviewed seven dependency proposals on 2026-12-13. The product uses
Node 24. The site and its browser suite have independent lockfiles.

| Proposal | Disposition | What to verify |
| --- | --- | --- |
| [#465](https://github.com/VitalyTolstik/janosik/pull/465) | Refresh after the split. Adopt compatible fixes in the product lockfile, including Nest 11.2.12, Multer 2.5.0, Nodemailer 10.6.6, the editor, router and all pinned Remotion packages (4.0.549). | Clean install, builds, uploads and mail, editing, board navigation, media typecheck and demo export. The old grouped diff includes the removed workspace. |
| [#360](https://github.com/VitalyTolstik/janosik/pull/360) | Keep both images on Node 24, matching local development and CI. | Move the runtime in a separate change with the native Prisma, media and SQLite checks. |
| [#353](https://github.com/VitalyTolstik/janosik/pull/353) | Refresh action hashes independently after the workflow changes. | Compare the new list with current actions. Exercise the publish conditions and both manifests without publishing. |
| [#154](https://github.com/VitalyTolstik/janosik/pull/154) | Keep the Express adapter and core on Nest 11. | Upgrade the framework as a unit after checking peer dependencies and upload compatibility. |
| [#113](https://github.com/VitalyTolstik/janosik/pull/113) | Keep Prisma and its client at 6.19.3 for this change. Treat the migration tooling advisories as an open release risk. | Rehearse Prisma 7 generation, migrations, upgrade and rollback on a disposable restore. |
| [#112](https://github.com/VitalyTolstik/janosik/pull/112) | Keep jsdom 29.1.1. | Compare DOM, selection, focus and drag behaviour with Chromium before switching test environments. |
| [#110](https://github.com/VitalyTolstik/janosik/pull/110) | Keep TypeScript 5.9.3. | Test compiler, declaration output, aliases and ESLint in every workspace before migrating. |

## Audit and release checks

The comparison used `npm audit --json` and `npm audit --omit=dev --json`
after removing the site. The second command reported 30 affected package
entries before the refresh and five afterwards, including indirect dependencies.
They are Prisma, its configuration dependencies (deepmerge-ts and effect) and
the MCP copy of Zod 3. Check applicability before release. The report counts
dependent packages, so the count is not a count of distinct security issues.
The full product audit still includes development tools. Review the site and
browser reports separately. Avoid forcing incompatible majors into the lockfile.

Dependency updates are reviewed manually. Check repository security alerts,
pinned GitHub Actions and Docker base images with each release candidate.
Repeat both audit commands after a lockfile change and before each release.
Record decisions on the release board and submit compatible updates in a
focused pull request.

The root manifest sets the release number for App and the npm workspaces.
For a Lite-only patch, update the version in `src-tauri/tauri.conf.json`,
`src-tauri/Cargo.toml` and the `janosik-desktop` entry in `src-tauri/Cargo.lock`.
Run `DESKTOP_RELEASE_TAG=desktop-vX.Y.Z node scripts/check-release-version.mjs`.
Tag the verified main commit only as `desktop-vX.Y.Z` and publish the verified
bundles with `--latest=false`. The server installer follows the latest App release.
Update the Lite download links after checking the public assets.

For a coordinated release, tag the same commit as `vX.Y.Z`,
`desktop-vX.Y.Z` and `mcp-vX.Y.Z`. Verify the image labels, compiled API
and UI versions, embedded MCP package, npm registry entry and desktop
installers. Export the guides and Cloud kit from that commit. Check the
download links against the published assets when updating the website.
