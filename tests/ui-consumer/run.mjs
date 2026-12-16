import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  cp,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { preview, runnerImport } from "vite";

const root = resolve(import.meta.dirname, "../..");
const ui = join(root, "ui");
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const product = await read(join(ui, "package.json"));
const peers = [
  "react",
  "react-dom",
  "react-router-dom",
  "react-i18next",
  "i18next",
];

function run(cwd, script, ...args) {
  execFileSync(process.execPath, [script, ...args], {
    cwd,
    env: { HOME: process.env.HOME, PATH: process.env.PATH },
    stdio: "inherit",
  });
}

async function buildConsumer(dir) {
  const lock = await read(join(root, "package-lock.json"));
  const versions = (names) =>
    Object.fromEntries(
      names.map((name) => [
        name,
        lock.packages["node_modules/" + name].version,
      ]),
    );
  const manifest = {
    name: "ui-consumer",
    type: "module",
    private: true,
    dependencies: { "@janosik/ui": "file:ui.tgz", ...versions(peers) },
    devDependencies: versions([
      "@types/node",
      "@types/react",
      "@types/react-dom",
      "typescript",
      "vite",
    ]),
  };
  await cp(join(import.meta.dirname, "fixture"), dir, { recursive: true });
  await copyFile(join(root, ".artifacts/runtime/ui.tgz"), join(dir, "ui.tgz"));
  await copyFile(
    join(root, "package-lock.json"),
    join(dir, "package-lock.json"),
  );
  await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
  const flags = [
    "--prefer-offline",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
  ];
  run(
    dir,
    process.env.npm_execpath,
    "install",
    "--package-lock-only",
    ...flags,
  );
  const { packages } = await read(join(dir, "package-lock.json"));
  for (const [path, entry] of Object.entries(packages)) {
    if (!path) continue;
    assert.ok(path.startsWith("node_modules/") && !entry.link, path);
    assert.doesNotMatch(path, /@janosik\/(shared|brand)/);
  }
  for (const dependency of [...peers, "react-router"]) {
    const matches = Object.keys(packages).filter((path) =>
      path.endsWith("node_modules/" + dependency),
    );
    assert.deepEqual(matches, ["node_modules/" + dependency]);
  }
  run(dir, process.env.npm_execpath, "ci", ...flags);
  const modules = join(dir, "node_modules");
  await copyFile(
    join(modules, "@janosik/ui/index.html"),
    join(dir, "index.html"),
  );
  run(dir, join(modules, "typescript/bin/tsc"));
  run(dir, join(modules, "vite/bin/vite.js"), "build", "--logLevel", "warn");
}

// The browser exercises compiled apps only. Test doubles serve the same
// in-memory HTTP and SSE responses as the UI integration tests.
async function fakeModule(file) {
  return (
    await runnerImport(join(ui, "src", file), {
      configFile: false,
      resolve: {
        alias: {
          "@": join(ui, "src"),
          "@janosik/shared": join(root, "shared/src/index.ts"),
        },
      },
    })
  ).module;
}

async function serve(dir) {
  const { FakeServer } = await fakeModule("test/fake-server.ts");
  const { FakeAdminServer, adminUser, emptyAdminState } = await fakeModule(
    "admin/test/fake-admin-server.ts",
  );
  const board = {
    id: "board-1",
    title: "Test board",
    columns: [],
    cards: {},
    labels: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const boards = new FakeServer([
    board,
    { ...board, id: "old", title: "Archive", archivedAt: 2 },
  ]);
  boards.role = "MEMBER";
  const admin = new FakeAdminServer({
    ...emptyAdminState(),
    users: [adminUser()],
  });
  const responses = new Map([
    ["/api/v1/announcements/active", []],
    [
      "/api/v1/auth/config",
      {
        allowRegistration: false,
        allowPublicShares: false,
        docsBaseUrl: null,
        limits: { boards: null, importBytes: 1048576 },
      },
    ],
    [
      "/api/v1/users/me/notifications",
      {
        items: [],
        nextCursor: null,
        unreadCount: 0,
        counts: { all: 0, mentions: 0, approvals: 0, system: 0 },
      },
    ],
  ]);
  const server = await preview({
    root: dir,
    configFile: false,
    base: "/app/",
    preview: { host: "127.0.0.1", port: 0 },
    plugins: [
      {
        name: "synthetic-api",
        configurePreviewServer({ middlewares }) {
          middlewares.use(async (req, res, next) => {
            if (!req.url.startsWith("/api/v1/")) return next();
            try {
              const path = req.url.split("?")[0];
              const handler = path.startsWith("/api/v1/admin/")
                ? admin.fetchImpl
                : boards.handle;
              const response = responses.has(path)
                ? Response.json(responses.get(path))
                : path === "/api/v1/browser-diagnostics"
                  ? new Response(null, { status: 204 })
                  : await handler(req.url, { method: req.method });
              res.writeHead(
                response.status,
                Object.fromEntries(response.headers),
              );
              if (!response.body) return res.end();
              const stream = Readable.fromWeb(response.body);
              res.on("close", () => stream.destroy());
              stream.pipe(res);
            } catch (error) {
              next(error);
            }
          });
        },
      },
    ],
  });
  return { server, boards, admin, base: server.resolvedUrls.local[0] };
}

async function verifyAssets(page, base) {
  const info = await page.evaluate(async () => {
    const fonts = await Promise.all(
      [500, 700].map((weight) =>
        document.fonts.load(weight + ' 16px "Space Grotesk"'),
      ),
    );
    const version = await (await fetch("/app/version.json")).json();
    return {
      fonts: fonts.map((faces) => faces.map((face) => face.status)),
      brand: getComputedStyle(document.documentElement).getPropertyValue(
        "--janosik-font-display",
      ),
      scope: (await navigator.serviceWorker.ready).scope,
      version,
      stamp: document.querySelector('meta[name="janosik-build"]').content,
      cached: (await (await caches.open(version.build)).keys()).map(
        (request) => request.url,
      ),
    };
  });
  assert.deepEqual(info.fonts, [["loaded"], ["loaded"]]);
  assert.match(info.brand, /Space Grotesk/);
  assert.equal(info.scope, base);
  assert.equal(info.version.version, product.version);
  assert.equal(info.stamp, info.version.build);
  assert.ok(
    info.cached.some(
      (url) => url.includes("/app/assets/") && url.endsWith(".js"),
    ),
  );
  assert.ok(info.cached.every((url) => url.startsWith(base)));
  for (const asset of [
    "manifest.webmanifest",
    "favicon.ico",
    "icon.svg",
    "icons/icon-192.png",
    "icons/icon-512.png",
    "icons/maskable-512.png",
    "sw.js",
  ]) {
    const response = await page.request.get(base + asset);
    assert.equal(response.status(), 200);
    assert.doesNotMatch(response.headers()["content-type"], /html/);
  }
}

async function exercise(browser, dir, extended) {
  const { server, boards, admin, base } = await serve(dir);
  const context = await browser.newContext({
    locale: "en",
    colorScheme: "light",
  });
  const page = await context.newPage();
  const scripts = [];
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 400)
      errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  page.on("request", (request) => {
    if (request.resourceType() === "script") scripts.push(request.url());
  });
  const probeLoaded = (name) =>
    scripts.some((url) => url.includes("/Probe" + name + "-"));
  const go = (path) =>
    page.goto(base + path, { waitUntil: "domcontentloaded" });
  const panel = page.getByTestId("probe-panel");
  const button = page.getByTestId("board-extension-action");
  try {
    await go("board/board-1?panel=x-board");
    await expect(page.getByTestId("board-title")).toHaveText("Test board");
    await verifyAssets(page, base);
    if (!extended) {
      await expect(button).toHaveCount(0);
      await expect(page.locator("[data-workspace-panel]")).toHaveCount(0);
      await go("admin/users/u-1?tab=x-user");
      await expect(page.getByTestId("admin-user-tab-overview")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await go("admin/settings?tab=x-settings");
      await expect(page.getByTestId("admin-hub-tab-general")).toBeVisible();
      assert.equal(
        admin.requests.some((r) => r.path === "/admin/auth/me"),
        false,
      );
      assert.equal(
        (await readdir(join(dir, "dist/assets"))).some((name) =>
          name.startsWith("Probe"),
        ),
        false,
      );
      return;
    }

    await expect(panel).toHaveText("board-1|MEMBER|en|en|/board/board-1|0");
    await panel.click();
    await expect(panel).toHaveText(/\|1$/);
    assert.equal(probeLoaded("Settings"), false);
    assert.equal(probeLoaded("User"), false);
    await page.keyboard.press("Escape");
    await expect(button).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(panel).toBeVisible();
    await panel.click();
    await page.keyboard.press("Control+k");
    await expect(page.getByTestId("global-search-input")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveText(/\|1$/);
    await page.goBack();
    await expect(button).toBeFocused();
    await page.goForward();
    await expect(panel).toBeVisible();
    // Close search and its underlying panel in one history traversal.
    await page.keyboard.press("Control+k");
    await expect(page.getByTestId("global-search-input")).toBeVisible();
    await page.evaluate(() => history.go(-2));
    await expect(button).toBeFocused();
    await page.goForward();
    await expect(panel).toBeVisible();
    boards.role = "VIEWER";
    const refreshed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/v1/boards",
    );
    boards.publishMembership("board-1", boards.account.id, "updated");
    const summaries = await (await refreshed).json();
    assert.equal(
      summaries.find((board) => board.id === "board-1").role,
      "VIEWER",
    );
    await expect(page.getByTestId("header-undo")).toHaveCount(0);
    await expect(button).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    boards.role = "ADMIN";
    await go("board/old?archived=1&panel=x-board");
    await expect(page.getByTestId("board-title")).toHaveText("Archive");
    await expect(button).toHaveCount(0);
    await expect(panel).toHaveCount(0);

    admin.sessionRole = "OPERATOR";
    await go("admin/settings?tab=x-settings");
    await expect(page.getByTestId("admin-hub-tab-general")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.getByTestId("admin-hub-tab-x-settings")).toHaveCount(0);
    assert.equal(probeLoaded("Settings"), false);
    await go("admin/users?status=active");
    await page
      .getByTestId("admin-user-row-u-1")
      .locator('[data-testid^="admin-row-actions-"]')
      .click();
    await page.getByRole("menuitem", { name: "User probe" }).click();
    await expect(page.getByTestId("probe-user")).toHaveText("u-1|OPERATOR|en");
    await expect(page.getByTestId("admin-user-tab-x-user")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    assert.equal(
      new URL(page.url()).searchParams.get("returnTo"),
      "/admin/users?status=active",
    );
    await page.reload();
    await expect(page.getByTestId("probe-user")).toBeVisible();
    await expect(page.locator("[data-workspace-panel]")).toHaveCount(0);

    await page.setViewportSize({ width: 375, height: 710 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => localStorage.setItem("janosik-theme", "dark"));
    await go("board/board-1?locale=ru");
    await expect(page.locator("html")).toHaveClass(/dark/);
    const title = page.getByTestId("board-title");
    await expect(title).toBeVisible();
    assert.ok((await title.boundingBox()).width >= 60);
    await expect(button).toHaveCount(0);
    const menu = page.getByTestId("board-menu-trigger");
    await menu.click();
    await page.getByRole("menuitem", { name: "Проверка доски" }).click();
    await expect(panel).toHaveText("board-1|ADMIN|ru|ru|/board/board-1|0");
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    admin.sessionRole = "OWNER";
    await go("admin/settings?tab=x-settings");
    const heading = page.getByRole("heading", { name: "Probe OWNER ru" });
    await expect(heading).toBeVisible();
    await expect(
      page.getByRole("tab", { name: "Проверка настроек" }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("[data-workspace-panel]")).toHaveCount(0);
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    admin.sessionRole = "OPERATOR";
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(heading).toHaveCount(0);
    await expect(page.getByTestId("admin-hub-tab-x-settings")).toHaveCount(0);
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => localStorage.setItem("janosik-theme", value),
          theme,
        );
        for (const lang of ["en", "ru"]) {
          await go(`board/board-1?panel=x-board&lng=${lang}`);
          await expect(page.locator("html")).toHaveClass(new RegExp(theme));
          await expect(panel).toHaveText(
            `board-1|ADMIN|${lang}|${lang}|/board/board-1|0`,
          );
          const box = await page
            .locator("[data-workspace-panel]")
            .boundingBox();
          assert.ok(
            Math.abs(box.width - (width === 390 ? width : width * 0.38)) <= 1,
          );
          await go(`admin/users/u-1?tab=x-user&lng=${lang}`);
          await expect(page.getByTestId("probe-user")).toHaveText(
            `u-1|OPERATOR|${lang}`,
          );
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          );
        }
      }
    }
  } finally {
    await context.close();
    await server.close();
    assert.deepEqual(errors, []);
  }
}

test(
  "compiled UI and isolated ESM consumer under /app/",
  { timeout: 180_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "janosik-ui-"));
    try {
      await buildConsumer(dir);
      const browser = await chromium.launch();
      try {
        await exercise(browser, dir, true);
        await exercise(browser, ui, false);
      } finally {
        await browser.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
