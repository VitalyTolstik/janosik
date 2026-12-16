import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { packOps } from "./kit/archive.mjs";
import { collectOps } from "./kit/ops.mjs";
import { inspectKit } from "./kit/verify.mjs";

const root = resolve(import.meta.dirname, "..");

function git(args, env = process.env) {
  return execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
}

// A private index materializes only tracked inputs. It cannot change the
// developer's checkout, reuse stale build outputs or include a local .env.
async function exportRevision(temp, revision) {
  const src = join(temp, "source");
  await mkdir(src);
  const env = { ...process.env, GIT_INDEX_FILE: join(temp, "index") };
  git(["read-tree", revision], env);
  git(["checkout-index", "--all", "--prefix=" + src + sep], env);
  return src;
}

function build(source) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("Use npm run pack:kit.");
  const run = (...args) =>
    execFileSync(process.execPath, [npm, ...args], {
      cwd: source,
      // Start a new npm project without the parent's lifecycle flags or app settings.
      env: {
        PATH: dirname(process.execPath) + ":/usr/bin:/bin",
        HOME: process.env.HOME,
        CI: "true",
      },
      stdio: "inherit",
    });
  run("ci", "--prefer-offline", "--no-audit", "--no-fund");
  run("run", "prisma:generate", "-w", "backend");
  run("run", "pack:runtime");
  run("run", "pack:library", "-w", "ui");
}

async function packKit(output) {
  if (existsSync(output)) {
    throw new Error("Choose a new output directory for each kit build.");
  }
  if (
    process.versions.node.split(".")[0] !== "24" ||
    process.platform !== "linux"
  ) {
    throw new Error("The kit builder requires Node.js 24 on Linux.");
  }
  const revision = git(["rev-parse", "--verify", "HEAD^{commit}"]);
  git(["diff", "--quiet", revision, "--"]);
  execFileSync(process.execPath, ["scripts/check-release-version.mjs"], {
    cwd: root,
    stdio: "inherit",
  });
  await mkdir(dirname(output), { recursive: true });
  const temp = await mkdtemp(join(tmpdir(), "janosik-build-"));
  try {
    const source = await exportRevision(temp, revision);
    const ops = await collectOps(source);
    build(source);
    const stage = await mkdtemp(join(dirname(output), ".kit-"));
    try {
      for (const name of ["sdk.tgz", "runtime.tgz", "ui.tgz"]) {
        await copyFile(
          join(source, ".artifacts/runtime", name),
          join(stage, name),
        );
      }
      await writeFile(join(stage, "ops.tar"), await packOps(ops));
      const { manifest } = await inspectKit(stage, revision);
      await writeFile(
        join(stage, "manifest.json"),
        JSON.stringify(manifest, null, 2) + "\n",
      );
      await rename(stage, output);
      console.log("Built Janosik", manifest.version, revision, "in", output);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

await packKit(resolve(process.argv[2] ?? ".artifacts/kit"));
