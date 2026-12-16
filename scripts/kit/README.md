# Janosik core kit

Build a local candidate from a clean Git revision with Node.js 24 and npm on Linux amd64 or arm64. Run from the repository root. The integration test also needs Docker Compose and access to the dependency registries. No private repository, public npm release or running Janosik instance is required.

```sh
npm ci
npm run test:kit:unit
npm run pack:kit
npm run verify:kit -- .artifacts/kit "$(git rev-parse HEAD)"
npm run test:kit
```

The builder uses a temporary Git index to export the committed tree. It installs dependencies in a clean directory, generates Prisma Client and runs the existing runtime and UI packers. Local configuration and previous build output stay out of the export. Choose a new output directory for each build. To compare two builds of the same commit on the same platform, run the following after the first build.

```sh
npm run pack:kit -- .artifacts/second
npm run verify:kit -- .artifacts/second "$(git rev-parse HEAD)"
diff -qr .artifacts/kit .artifacts/second
```

| File | Contents |
| --- | --- |
| `sdk.tgz` | Policy interfaces, capabilities and declarations |
| `runtime.tgz` | Compiled API and public runtime entry point |
| `ui.tgz` | Browser and administration entry points, Vite integration, styles, assets and licenses |
| `ops.tar` | Prisma schema and ordered migrations, CLI, journal modules and data, gateway error pages, licenses and a startup template |
| `manifest.json` | Full source revision, product and contract versions, platform, capabilities, packer version, NestJS and Prisma versions, schema and migration digests, archive sizes, file counts and SHA-256 digests |

The SQL tree digest covers the UTF-8 JSON array of sorted pairs of repository-relative migration paths and lowercase SHA-256 digests. The latest migration uses the full directory name, including the suffix. Apply the bundled history once and generate Prisma Client for the deployment target. The startup template assumes the self-hosted filesystem layout. A host supplies its own server entry point and configuration.

Verification checks the exact file list, archive paths and metadata, dependency and import contracts, declarations and selected markers for local paths and credentials. It never imports JavaScript from a candidate. The integration test then **executes the packages** in clean projects. It builds the UI, starts the API with and without a policy, runs the master CLI and writes and reads a journal event. The test database and journal are disposable.

Use only trusted local builds. These manifests are unsigned. The checks detect accidental changes and inconsistent artifacts. Authenticate the manifest and pin its revision before using an externally supplied kit. Review the allowlists when changing entry points, dependencies, assets or deployment files. The self-hosted Docker build works directly from the public repository and excludes `.artifacts`.
