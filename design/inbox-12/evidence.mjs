/**
 * INBOX-12 visual + accessibility evidence.
 *
 * Seeds a disposable API database with the inbox states used to prove the
 * app-scale typography and keyboard/a11y contract:
 *   normal   — rich mentions (incl. a long actor name), approval, system, invites
 *   digits   — 3-digit counters and three pending invitations at 441 px
 *   empty    — every empty state
 * and captures the full `/inbox` matrix, the bell, profile notification
 * settings, the RU board-switcher retry row and 200 % zoom layouts.
 *
 * Usage (visual backend :3101, Vite :5190):
 *   DATABASE_URL=postgresql://janosik:janosik@localhost:5433/janosik_inbox12 \
 *   EVIDENCE_API=http://localhost:3101/api/v1 \
 *   EVIDENCE_UI=http://localhost:5190 \
 *   node design/inbox-12/evidence.mjs
 */
import { PrismaClient } from "@prisma/client";
import { argon2id, hash as argonHash } from "argon2";
import { chromium } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const API = process.env.EVIDENCE_API ?? "http://localhost:3101/api/v1";
const UI = process.env.EVIDENCE_UI ?? "http://localhost:5190";
process.env.DATABASE_URL =
  process.env.EVIDENCE_DATABASE_URL ??
  "postgresql://janosik:janosik@localhost:5433/janosik_inbox12";
const PASSWORD = "correct horse battery";
const STAMP = Date.now();
const RUN_BUCKET = Math.floor(Date.now() / 60_000) % 200;
const prisma = new PrismaClient();
const AXE_SOURCE = readFileSync(
  join(process.cwd(), "node_modules/axe-core/axe.min.js"),
  "utf8",
);

const WIDTHS = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
];
const THEMES = ["light", "dark"];
const LANGS = ["en", "ru"];
const TABS = ["all", "mentions", "invitations", "approvals", "system"];

const TEXT = {
  approval: {
    en: {
      title: "Approval requested",
      body: "An agent wants to move “Checkout flow copy” to Done. Review the request in Agents.",
    },
    ru: {
      title: "Требуется согласование",
      body: "Агент хочет переместить «Checkout flow copy» в Done. Проверьте запрос в «Агентах».",
    },
  },
  assigned: {
    en: {
      title: "A card was assigned to you",
      body: "Anna Meyer assigned you “Empty states” on board “Website Redesign”.",
    },
    ru: {
      title: "Вам назначили карточку",
      body: "Анна Майер назначила вам «Empty states» на доске «Website Redesign».",
    },
  },
  system: {
    en: {
      title: "Agent claim expired",
      body: "Atlas released the claim on “Empty states”.",
    },
    ru: {
      title: "Резервирование агента истекло",
      body: "Atlas освободил карточку «Empty states».",
    },
  },
};

function api(path, options = {}) {
  return fetch(`${API}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.ip === undefined ? {} : { "X-Forwarded-For": options.ip }),
      ...(options.token === undefined
        ? {}
        : { Authorization: `Bearer ${options.token}` }),
      ...(options.headers ?? {}),
    },
  }).then(async (response) => {
    if (!response.ok) {
      throw new Error(
        `${options.method ?? "GET"} ${path} -> ${response.status} ${await response.text()}`,
      );
    }
    const text = await response.text();
    return text === "" ? null : JSON.parse(text);
  });
}

async function ensureAccount(email, displayName) {
  const passwordHash = await argonHash(PASSWORD, { type: argon2id });
  return prisma.user.upsert({
    where: { email },
    update: {
      passwordHash,
      displayName,
      disabledAt: null,
      emailVerifiedAt: new Date(),
    },
    create: {
      email,
      passwordHash,
      displayName,
      emailVerifiedAt: new Date(),
    },
  });
}

async function loginAccount(email, ip) {
  const response = await fetch(`${API}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!response.ok) {
    throw new Error(
      `POST /auth/login -> ${response.status} ${await response.text()}`,
    );
  }
  const body = await response.json();
  return { token: body.accessToken, id: body.user.id };
}

async function command(token, boardId, action) {
  await api(`/boards/${boardId}/commands`, {
    method: "POST",
    token,
    body: JSON.stringify({
      commandId: randomUUID(),
      action: { boardId, at: Date.now(), ...action },
    }),
  });
}

async function createBoard(token, title) {
  return api("/boards", {
    method: "POST",
    token,
    body: JSON.stringify({ title }),
  });
}

async function invite(boardToken, boardId, email, role = "MEMBER") {
  return api(`/boards/${boardId}/members`, {
    method: "POST",
    token: boardToken,
    body: JSON.stringify({ email, role }),
  });
}

async function createInviter(index, invites) {
  const email = `inbox12-inviter-${STAMP}@example.com`;
  await ensureAccount(email, "Anna Meyer");
  const login = await loginAccount(email, `10.${RUN_BUCKET}.${index + 40}.1`);
  for (const title of invites) {
    const board = await createBoard(login.token, title);
    await invite(login.token, board.id, `inbox12-normal-${STAMP}@example.com`);
  }
  return login;
}

async function seedNormal(index) {
  const email = `inbox12-normal-${STAMP}@example.com`;
  const user = await ensureAccount(email, "Mira Sokolova");
  const login = await loginAccount(email, `10.${RUN_BUCKET}.${index + 1}.1`);
  const board = await createBoard(login.token, "Website Redesign");
  const columnId = randomUUID();
  await command(login.token, board.id, {
    type: "ADD_COLUMN",
    newColumnId: columnId,
    title: "In progress",
  });
  const card = async (title) => {
    const id = randomUUID();
    await command(login.token, board.id, {
      type: "ADD_CARD",
      newCardId: id,
      columnId,
      title,
    });
    return id;
  };
  const checkout = await card("Checkout flow copy");
  const empty = await card("Empty states");
  const rows = [];
  const add = async (row) => {
    const created = await prisma.attentionNotification.create({ data: row });
    rows.push({ id: created.id });
    return created;
  };
  const base = { userId: user.id, boardId: board.id, readAt: null };

  await add({
    ...base,
    type: "comment.mention",
    cardId: checkout,
    commentId: `comment-${randomUUID()}`,
    dedupKey: `comment.mention:normal-a-${randomUUID()}:${user.id}`,
    title: "You were mentioned",
    body: "Mention in Checkout flow copy",
    createdAt: new Date(Date.now() - 2 * 60_000),
    data: {
      cardId: checkout,
      commentId: "comment-normal",
      actorId: "anna",
      actorName: "Alexandria-Cassandra Van Der Longlastname [QA]",
      boardTitle: board.title,
      cardTitle: "Checkout flow copy",
      excerpt:
        "Could you take a look at the empty-state copy, @Mira Sokolova? The tone feels a little too formal.",
    },
  });
  await add({
    ...base,
    type: "comment.mention",
    cardId: checkout,
    commentId: `comment-${randomUUID()}`,
    dedupKey: `comment.mention:normal-b-${randomUUID()}:${user.id}`,
    title: "You were mentioned",
    body: "Mention in Checkout flow copy",
    createdAt: new Date(Date.now() - 11 * 60_000),
    data: {
      cardId: checkout,
      commentId: "comment-normal-2",
      actorId: "anna",
      actorName: "Anna Meyer",
      boardTitle: board.title,
      cardTitle: "Checkout flow copy",
      excerpt:
        "The launch checklist is frozen here for reference, @Mira Sokolova.",
    },
  });
  await add({
    ...base,
    type: "approval.requested",
    cardId: checkout,
    dedupKey: `approval.requested:normal-${randomUUID()}:${user.id}`,
    title: TEXT.approval.en.title,
    body: TEXT.approval.en.body,
    createdAt: new Date(Date.now() - 18 * 60_000),
    data: { approvalId: "approval-normal", action: "MOVE_CARD", risk: "low" },
  });
  await add({
    ...base,
    type: "claim.expired",
    cardId: empty,
    dedupKey: `claim.expired:normal-${randomUUID()}:${user.id}`,
    title: TEXT.system.en.title,
    body: TEXT.system.en.body,
    createdAt: new Date(Date.now() - 32 * 60_000),
    data: { cardId: empty, agentName: "Atlas" },
  });
  await add({
    ...base,
    type: "card.assigned",
    cardId: empty,
    dedupKey: `card.assigned:normal-${randomUUID()}:${user.id}`,
    title: TEXT.assigned.en.title,
    body: TEXT.assigned.en.body,
    readAt: new Date(Date.now() - 10 * 60_000),
    createdAt: new Date(Date.now() - 2 * 60 * 60_000),
    data: { assigneeId: user.id, cardId: empty, actorName: "Anna Meyer" },
  });

  await createInviter(index, ["Design System"]);
  return { state: "normal", email, id: user.id, boardId: board.id, rows };
}

async function seedDigits(index) {
  const email = `inbox12-digits-${STAMP}@example.com`;
  const user = await ensureAccount(email, "Mira Sokolova");
  const login = await loginAccount(email, `10.${RUN_BUCKET}.${index + 10}.1`);
  const board = await createBoard(login.token, "Counter edge");
  const now = Date.now();
  await prisma.attentionNotification.createMany({
    data: Array.from({ length: 123 }, (_, i) => ({
      userId: user.id,
      boardId: board.id,
      type: "claim.expired",
      dedupKey: `claim.expired:digits-${STAMP}-${i}:${user.id}`,
      title: TEXT.system.en.title,
      body: TEXT.system.en.body,
      createdAt: new Date(now - (i + 1) * 60_000),
    })),
  });
  const created = await prisma.attentionNotification.findMany({
    where: {
      userId: user.id,
      dedupKey: { startsWith: `claim.expired:digits-` },
    },
    select: { id: true, type: true },
  });
  const inviterEmail = `inbox12-inviter-digits-${STAMP}@example.com`;
  await ensureAccount(inviterEmail, "Anna Meyer");
  const inviter = await loginAccount(
    inviterEmail,
    `10.${RUN_BUCKET}.${index + 30}.1`,
  );
  for (const title of ["Alpha board", "Beta board", "Gamma board"]) {
    const invitedBoard = await createBoard(inviter.token, title);
    await invite(inviter.token, invitedBoard.id, email);
  }
  return {
    state: "digits",
    email,
    id: user.id,
    boardId: board.id,
    rows: created,
  };
}

async function seedEmpty(index) {
  const email = `inbox12-empty-${STAMP}@example.com`;
  const user = await ensureAccount(email, "Mira Sokolova");
  const login = await loginAccount(email, `10.${RUN_BUCKET}.${index + 20}.1`);
  const board = await createBoard(login.token, "Quiet board");
  return { state: "empty", email, id: user.id, boardId: board.id, rows: [] };
}

async function localize(accounts, lang) {
  for (const account of accounts) {
    for (const row of account.rows) {
      if (row.type === "comment.mention") continue;
      const text =
        row.type === "approval.requested"
          ? TEXT.approval[lang]
          : row.type === "card.assigned"
            ? TEXT.assigned[lang]
            : TEXT.system[lang];
      await prisma.attentionNotification.update({
        where: { id: row.id },
        data: { title: text.title, body: text.body },
      });
    }
  }
}

async function login(page, email) {
  await page.goto(`${UI}/login`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("login-email").fill(email);
  await page.getByTestId("login-password").fill(PASSWORD);
  await page.getByRole("button", { name: /sign in|войти/i }).click();
  await page
    .getByTestId("login-email")
    .waitFor({ state: "detached", timeout: 20_000 });
}

async function setTheme(page, theme) {
  await page.evaluate((nextTheme) => {
    const html = document.documentElement;
    html.classList.toggle("light", nextTheme === "light");
    html.classList.toggle("dark", nextTheme === "dark");
    localStorage.setItem("janosik-theme", nextTheme);
  }, theme);
}

async function waitForInbox(page, lang, theme, empty) {
  await page
    .locator("#inbox-page-title")
    .waitFor({ state: "visible", timeout: 20_000 });
  await page
    .waitForFunction(
      ({ expectedTitle, expectedTheme, expectEmpty }) => {
        const title = document.querySelector("#inbox-page-title")?.textContent;
        const html = document.documentElement;
        const themeOk =
          html.classList.contains(expectedTheme) &&
          !html.classList.contains(expectedTheme === "dark" ? "light" : "dark");
        const rows = document.querySelectorAll(
          '[data-testid="inbox-row"]',
        ).length;
        const emptyShown =
          document.querySelector('[data-testid="inbox-empty"]') !== null;
        const skeleton =
          document.querySelector('[data-testid="inbox-skeleton"]') !== null;
        return (
          title?.includes(expectedTitle) === true &&
          themeOk &&
          !skeleton &&
          (expectEmpty ? emptyShown : rows > 0)
        );
      },
      {
        expectedTitle: lang === "ru" ? "Входящие" : "Inbox",
        expectedTheme: theme,
        expectEmpty: empty,
      },
      { timeout: 20_000 },
    )
    .catch(async (error) => {
      console.error(
        "inbox wait failed",
        lang,
        theme,
        page.url(),
        (await page.textContent("body").catch(() => "?"))?.slice(0, 300),
      );
      throw error;
    });
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(120);
}

async function measure(page) {
  return page.evaluate(() => {
    const pick = (selector) => document.querySelector(selector);
    const fontSize = (selector) =>
      pick(selector) === null
        ? null
        : getComputedStyle(pick(selector)).fontSize;
    const box = (selector) => {
      const node = pick(selector);
      if (node === null) return null;
      const rect = node.getBoundingClientRect();
      return {
        top: Math.round(rect.top),
        left: Math.round(rect.left),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        right: Math.round(rect.right),
      };
    };
    const tabs = [
      ...document.querySelectorAll(
        'button[role="tab"][data-testid^="inbox-tab-"]',
      ),
    ];
    const tabOverflow = tabs.filter(
      (tab) => tab.scrollWidth - tab.clientWidth > 1,
    ).length;
    const tabLabels = tabs.flatMap((tab) =>
      [
        ...tab.querySelectorAll(
          '[data-testid^="inbox-tab-label-"], [data-testid^="inbox-tab-short-"]',
        ),
      ]
        .filter((label) => label.getBoundingClientRect().width > 0)
        .map((label) => ({
          tab: tab.dataset.testid,
          testid: label.dataset.testid,
          text: label.textContent?.trim() ?? "",
          clientWidth: label.clientWidth,
          scrollWidth: label.scrollWidth,
          overflow: label.scrollWidth - label.clientWidth,
        })),
    );
    const tabLabelOverflow = tabLabels.filter(
      (label) => label.overflow > 0,
    ).length;
    const mentionAction = pick('[data-testid="inbox-mention-action"]');
    const mentionTitle = pick('[data-testid="inbox-mention-title"]');
    const actionBox = mentionAction?.getBoundingClientRect();
    const titleBox = mentionTitle?.getBoundingClientRect();
    return {
      docOverflow:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      htmlClasses: document.documentElement.className,
      bodyBackground: getComputedStyle(document.body).backgroundColor,
      tabCount: tabs.length,
      tabOverflow,
      tabLabelOverflow,
      tabLabels,
      tabFont: fontSize('[data-testid="inbox-tab-all"]'),
      tabCountFont: fontSize('[data-testid="inbox-tab-count-all"]'),
      sectionFont: fontSize('[data-testid="inbox-section-count"]'),
      rowTitleFont: fontSize('[data-testid="inbox-mention-title"]'),
      excerptFont: fontSize('[data-testid="inbox-mention-excerpt"]'),
      timeFont: fontSize('[data-testid="inbox-row"] time'),
      summaryFont: fontSize('[data-testid="inbox-panel"] p'),
      railFont: fontSize('[data-testid="inbox-rail"] p'),
      mentionActionVisible:
        actionBox !== undefined &&
        titleBox !== undefined &&
        actionBox.bottom <= titleBox.bottom + 1 &&
        actionBox.top >= titleBox.top - 1,
      mentionActionText: mentionAction?.textContent?.trim() ?? null,
      mentionActionBox: actionBox
        ? {
            top: Math.round(actionBox.top),
            bottom: Math.round(actionBox.bottom),
          }
        : null,
      mentionTitleBox: titleBox
        ? {
            top: Math.round(titleBox.top),
            bottom: Math.round(titleBox.bottom),
          }
        : null,
      tabs: tabs.map((tab) => ({
        testid: tab.dataset.testid,
        text: tab.textContent?.replace(/\s+/g, " ").trim(),
        width: Math.round(tab.getBoundingClientRect().width),
        overflow: tab.scrollWidth - tab.clientWidth,
      })),
      rowCount: document.querySelectorAll('[data-testid="inbox-row"]').length,
      empty: pick('[data-testid="inbox-empty"]') !== null,
      panelBox: box('[data-testid="inbox-panel"]'),
    };
  });
}

async function runAxe(page, state) {
  await page.addScriptTag({ content: AXE_SOURCE });
  const result = await page.evaluate(async () => {
    // @ts-expect-error injected at runtime
    const axe = window.axe;
    return axe.run(document, {
      runOnly: {
        type: "tag",
        values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"],
      },
    });
  });
  return {
    state,
    url: page.url(),
    violations: result.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      help: violation.help,
      nodes: violation.nodes.map((node) => ({
        target: node.target,
        failureSummary: node.failureSummary,
      })),
    })),
    incomplete: result.incomplete.map((item) => item.id),
  };
}

async function capture(page, file, metrics, extra = {}) {
  const path = join(HERE, file);
  await page.screenshot({ path, fullPage: false, animations: "disabled" });
  const measured = await measure(page);
  metrics.push({ file, ...measured, ...extra });
  return path;
}

async function main() {
  mkdirSync(HERE, { recursive: true });
  const accounts = {
    normal: await seedNormal(0),
    digits: await seedDigits(1),
    empty: await seedEmpty(2),
  };
  const rows = await prisma.attentionNotification.findMany({
    where: { userId: accounts.normal.id },
    select: { id: true, type: true },
  });
  accounts.normal.rows = rows;

  writeFileSync(
    join(HERE, "seed.json"),
    `${JSON.stringify(
      Object.fromEntries(
        Object.entries(accounts).map(([key, value]) => [
          key,
          { state: value.state, email: value.email, boardId: value.boardId },
        ]),
      ),
      null,
      2,
    )}\n`,
  );

  const browser = await chromium.launch();
  const metrics = [];
  const axe = [];
  const consoleErrors = [];

  try {
    const normalContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: "light",
      reducedMotion: "reduce",
      extraHTTPHeaders: {
        "X-Forwarded-For": `10.${RUN_BUCKET}.101.1`,
      },
    });
    const normalPage = await normalContext.newPage();
    normalPage.on("console", (message) => {
      if (message.type() === "error") {
        consoleErrors.push(`normal: ${message.text()}`);
      }
    });
    await login(normalPage, accounts.normal.email);

    // Full page matrix: 5 widths × 2 themes × 2 locales.
    for (const lang of LANGS) {
      await localize([accounts.normal], lang);
      for (const theme of THEMES) {
        for (const viewport of WIDTHS) {
          await normalPage.setViewportSize(viewport);
          await normalPage.goto(`${UI}/inbox?lng=${lang}`, {
            waitUntil: "domcontentloaded",
          });
          await setTheme(normalPage, theme);
          await waitForInbox(normalPage, lang, theme, false);
          await capture(
            normalPage,
            `normal-${viewport.width}-${theme}-${lang}.png`,
            metrics,
            { state: "normal", width: viewport.width, theme, lang },
          );
        }
      }
    }

    // Every tab at 390 and 1440, both themes and locales.
    for (const lang of LANGS) {
      await localize([accounts.normal], lang);
      for (const theme of THEMES) {
        for (const width of [390, 1440]) {
          const height = width === 390 ? 844 : 900;
          await normalPage.setViewportSize({ width, height });
          await normalPage.goto(`${UI}/inbox?lng=${lang}`, {
            waitUntil: "domcontentloaded",
          });
          await setTheme(normalPage, theme);
          for (const tab of TABS) {
            await normalPage.getByTestId(`inbox-tab-${tab}`).click();
            await normalPage.waitForTimeout(80);
            if (tab === "invitations") {
              await normalPage
                .getByTestId("invitation-row")
                .first()
                .waitFor({ state: "visible", timeout: 10_000 });
            } else {
              await normalPage
                .locator(
                  '[data-testid="inbox-row"], [data-testid="inbox-empty"]',
                )
                .first()
                .waitFor({ state: "visible", timeout: 10_000 });
            }
            const state = `tab-${tab}-${width}-${theme}-${lang}`;
            await capture(normalPage, `${state}.png`, metrics, {
              state,
              width,
              theme,
              lang,
            });
            axe.push(await runAxe(normalPage, state));
          }
        }
      }
    }

    // Empty states.
    const emptyContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: "light",
      reducedMotion: "reduce",
      extraHTTPHeaders: {
        "X-Forwarded-For": `10.${RUN_BUCKET}.102.1`,
      },
    });
    const emptyPage = await emptyContext.newPage();
    await login(emptyPage, accounts.empty.email);
    for (const lang of LANGS) {
      for (const theme of THEMES) {
        for (const viewport of [
          { width: 390, height: 844 },
          { width: 1440, height: 900 },
        ]) {
          await emptyPage.setViewportSize(viewport);
          await emptyPage.goto(`${UI}/inbox?lng=${lang}`, {
            waitUntil: "domcontentloaded",
          });
          await setTheme(emptyPage, theme);
          await waitForInbox(emptyPage, lang, theme, true);
          const state = `empty-${viewport.width}-${theme}-${lang}`;
          await capture(emptyPage, `${state}.png`, metrics, {
            state,
            width: viewport.width,
            theme,
            lang,
          });
          axe.push(await runAxe(emptyPage, state));
        }
      }
    }
    await emptyContext.close();

    // Digits: 3-digit counters at 441, 390 and 1440.
    const digitsContext = await browser.newContext({
      viewport: { width: 441, height: 844 },
      colorScheme: "light",
      reducedMotion: "reduce",
      extraHTTPHeaders: {
        "X-Forwarded-For": `10.${RUN_BUCKET}.103.1`,
      },
    });
    const digitsPage = await digitsContext.newPage();
    await login(digitsPage, accounts.digits.email);
    for (const lang of LANGS) {
      await localize([accounts.digits], lang);
      for (const theme of THEMES) {
        for (const width of [390, 441, 1440]) {
          await digitsPage.setViewportSize({
            width,
            height: width === 1440 ? 900 : 844,
          });
          await digitsPage.goto(`${UI}/inbox?lng=${lang}`, {
            waitUntil: "domcontentloaded",
          });
          await setTheme(digitsPage, theme);
          await waitForInbox(digitsPage, lang, theme, false);
          const state = `digits-${width}-${theme}-${lang}`;
          await capture(digitsPage, `${state}.png`, metrics, {
            state,
            width,
            theme,
            lang,
          });
          axe.push(await runAxe(digitsPage, state));
        }
      }
    }
    await digitsContext.close();

    // Loading and error states (normal account).
    for (const lang of LANGS) {
      for (const theme of THEMES) {
        const stateLoading = `loading-390-${theme}-${lang}`;
        await normalPage.route("**/api/v1/users/me/notifications*", () => {});
        await normalPage.setViewportSize({ width: 390, height: 844 });
        await normalPage.goto(`${UI}/inbox?lng=${lang}`, {
          waitUntil: "domcontentloaded",
        });
        await setTheme(normalPage, theme);
        await normalPage
          .getByTestId("inbox-skeleton")
          .waitFor({ state: "visible", timeout: 20_000 });
        await capture(normalPage, `${stateLoading}.png`, metrics, {
          state: stateLoading,
          width: 390,
          theme,
          lang,
        });
        axe.push(await runAxe(normalPage, stateLoading));
        await normalPage.unroute("**/api/v1/users/me/notifications*");

        const stateError = `error-390-${theme}-${lang}`;
        await normalPage.route("**/api/v1/users/me/notifications*", (route) =>
          route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ code: "unavailable", retryable: true }),
          }),
        );
        await normalPage.goto(`${UI}/inbox?lng=${lang}`, {
          waitUntil: "domcontentloaded",
        });
        await setTheme(normalPage, theme);
        await normalPage
          .getByRole("alert")
          .waitFor({ state: "visible", timeout: 20_000 });
        await capture(normalPage, `${stateError}.png`, metrics, {
          state: stateError,
          width: 390,
          theme,
          lang,
        });
        axe.push(await runAxe(normalPage, stateError));
        await normalPage.unroute("**/api/v1/users/me/notifications*");
      }
    }

    // Bell: mobile sheet at 390 and desktop popover at 1440.
    for (const lang of LANGS) {
      await localize([accounts.normal], lang);
      for (const theme of THEMES) {
        for (const viewport of [
          { width: 390, height: 844 },
          { width: 1440, height: 900 },
        ]) {
          await normalPage.setViewportSize(viewport);
          await normalPage.goto(
            `${UI}/board/${accounts.normal.boardId}?lng=${lang}`,
            {
              waitUntil: "domcontentloaded",
            },
          );
          await setTheme(normalPage, theme);
          await normalPage.getByTestId("notifications-bell").click();
          await normalPage
            .getByTestId("inbox-panel")
            .waitFor({ state: "visible", timeout: 20_000 });
          await normalPage
            .getByTestId("inbox-row")
            .first()
            .waitFor({ state: "visible", timeout: 20_000 });
          const state = `bell-${viewport.width}-${theme}-${lang}`;
          await capture(normalPage, `${state}.png`, metrics, {
            state,
            width: viewport.width,
            theme,
            lang,
          });
          axe.push(await runAxe(normalPage, state));
          await normalPage.keyboard.press("Escape");
          await normalPage
            .getByTestId("inbox-panel")
            .waitFor({ state: "detached", timeout: 10_000 });
        }
      }
    }

    // Profile notification settings (normal account).
    for (const lang of LANGS) {
      for (const theme of THEMES) {
        for (const viewport of [
          { width: 390, height: 844 },
          { width: 1440, height: 900 },
        ]) {
          await normalPage.setViewportSize(viewport);
          await normalPage.goto(`${UI}/inbox?lng=${lang}&account=profile`, {
            waitUntil: "domcontentloaded",
          });
          await setTheme(normalPage, theme);
          await normalPage
            .getByTestId("account-notify-mentions")
            .waitFor({ state: "visible", timeout: 20_000 });
          await normalPage
            .getByTestId("account-notify-mentions")
            .scrollIntoViewIfNeeded();
          await normalPage.waitForTimeout(100);
          const state = `profile-${viewport.width}-${theme}-${lang}`;
          await capture(normalPage, `${state}.png`, metrics, {
            state,
            width: viewport.width,
            theme,
            lang,
          });
          axe.push(await runAxe(normalPage, state));
        }
      }
    }

    // RU board-switcher retry row below 440 px.
    await normalPage.route("**/api/v1/invitations*", (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable", retryable: true }),
      }),
    );
    await normalPage.setViewportSize({ width: 390, height: 844 });
    await normalPage.goto(`${UI}/board/${accounts.normal.boardId}?lng=ru`, {
      waitUntil: "domcontentloaded",
    });
    await setTheme(normalPage, "dark");
    await normalPage.getByTestId("board-switcher-trigger").click();
    await normalPage
      .getByTestId("switcher-invitations-error")
      .waitFor({ state: "visible", timeout: 20_000 });
    await capture(normalPage, "switcher-retry-390-dark-ru.png", metrics, {
      state: "switcher-retry",
      width: 390,
      theme: "dark",
      lang: "ru",
    });
    axe.push(await runAxe(normalPage, "switcher-retry-390-dark-ru"));
    await normalPage.unroute("**/api/v1/invitations*");

    // Keyboard semantics: roving tabs, Home/End, page focus and bell return.
    const keyboard = [];
    {
      await localize([accounts.normal], "en");
      await normalPage.setViewportSize({ width: 1440, height: 900 });
      await normalPage.goto(`${UI}/inbox?lng=en`, {
        waitUntil: "domcontentloaded",
      });
      await setTheme(normalPage, "light");
      await waitForInbox(normalPage, "en", "light", false);
      await normalPage.waitForTimeout(100);
      keyboard.push({
        check: "page-heading-focus",
        value: await normalPage.evaluate(
          () => document.activeElement?.id ?? null,
        ),
      });
      await normalPage.getByTestId("inbox-tab-all").focus();
      await normalPage.keyboard.press("ArrowRight");
      await normalPage.waitForTimeout(150);
      keyboard.push({
        check: "arrow-right",
        value: await normalPage.evaluate(() => ({
          active: document.activeElement?.dataset.testid ?? null,
          selected: document
            .querySelector('[data-testid="inbox-tab-mentions"]')
            ?.getAttribute("aria-selected"),
        })),
      });
      await normalPage.keyboard.press("End");
      await normalPage.waitForTimeout(150);
      keyboard.push({
        check: "end",
        value: await normalPage.evaluate(() => ({
          active: document.activeElement?.dataset.testid ?? null,
          selected: document
            .querySelector('[data-testid="inbox-tab-system"]')
            ?.getAttribute("aria-selected"),
        })),
      });
      await normalPage.keyboard.press("Home");
      await normalPage.waitForTimeout(150);
      keyboard.push({
        check: "home",
        value: await normalPage.evaluate(() => ({
          active: document.activeElement?.dataset.testid ?? null,
          selected: document
            .querySelector('[data-testid="inbox-tab-all"]')
            ?.getAttribute("aria-selected"),
        })),
      });
      await normalPage.getByTestId("inbox-tab-all").click();
      await normalPage.waitForTimeout(100);
      keyboard.push({
        check: "tab-focus-after-click",
        value: await normalPage.evaluate(
          () => document.activeElement?.dataset.testid ?? null,
        ),
      });

      await normalPage.goto(`${UI}/board/${accounts.normal.boardId}?lng=en`, {
        waitUntil: "domcontentloaded",
      });
      await normalPage.getByTestId("notifications-bell").focus();
      await normalPage.keyboard.press("Enter");
      await normalPage
        .getByTestId("inbox-panel")
        .waitFor({ state: "visible", timeout: 20_000 });
      await normalPage.keyboard.press("Escape");
      await normalPage
        .getByTestId("inbox-panel")
        .waitFor({ state: "detached", timeout: 10_000 });
      keyboard.push({
        check: "bell-focus-return",
        value: await normalPage.evaluate(
          () => document.activeElement?.dataset.testid ?? null,
        ),
      });
    }
    writeFileSync(
      join(HERE, "keyboard.json"),
      `${JSON.stringify(keyboard, null, 2)}\n`,
    );
    await normalContext.close();

    // 200 % browser zoom: the CSS viewport halves while the device scale
    // factor doubles, so the PNG keeps the physical 1440/768 size.
    const zoomContext = await browser.newContext({
      viewport: { width: 720, height: 450 },
      deviceScaleFactor: 2,
      colorScheme: "light",
      reducedMotion: "reduce",
      extraHTTPHeaders: {
        "X-Forwarded-For": `10.${RUN_BUCKET}.104.1`,
      },
    });
    const zoomPage = await zoomContext.newPage();
    await login(zoomPage, accounts.normal.email);
    for (const lang of LANGS) {
      await localize([accounts.normal], lang);
      for (const theme of THEMES) {
        for (const [physicalWidth, physicalHeight] of [
          [1440, 900],
          [768, 1024],
        ]) {
          await zoomPage.setViewportSize({
            width: physicalWidth / 2,
            height: physicalHeight / 2,
          });
          await zoomPage.goto(`${UI}/inbox?lng=${lang}`, {
            waitUntil: "domcontentloaded",
          });
          await setTheme(zoomPage, theme);
          await waitForInbox(zoomPage, lang, theme, false);
          const state = `zoom200-${physicalWidth}-${theme}-${lang}`;
          await capture(zoomPage, `${state}.png`, metrics, {
            state,
            width: physicalWidth,
            cssWidth: physicalWidth / 2,
            theme,
            lang,
            deviceScaleFactor: 2,
          });
          axe.push(await runAxe(zoomPage, state));
        }
      }
    }
    await zoomContext.close();
  } finally {
    await browser.close();
  }

  const labelFailures = metrics
    .filter((capture) => capture.tabLabelOverflow > 0)
    .map((capture) => ({
      file: capture.file,
      state: capture.state,
      labels: capture.tabLabels.filter((label) => label.overflow > 0),
    }));
  const worstLabel = metrics
    .flatMap((capture) =>
      capture.tabLabels.map((label) => ({
        file: capture.file,
        ...label,
      })),
    )
    .sort((left, right) => right.overflow - left.overflow)[0];
  const zoomApprovals = metrics
    .find((capture) => capture.state === "zoom200-768-dark-en")
    ?.tabLabels.find((label) => label.testid === "inbox-tab-short-approvals");

  writeFileSync(
    join(HERE, "measurements.json"),
    `${JSON.stringify(
      { captures: metrics, tabLabelFailures: labelFailures, consoleErrors },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(HERE, "axe.json"),
    `${JSON.stringify({ runs: axe }, null, 2)}\n`,
  );
  const violationCount = axe.reduce(
    (sum, run) => sum + run.violations.length,
    0,
  );
  console.log(
    `captured ${metrics.length} screenshots; axe runs: ${axe.length}; violations: ${violationCount}; inner tab-label overflow: ${labelFailures.length}; 384 CSS Approvals: ${zoomApprovals?.clientWidth}/${zoomApprovals?.scrollWidth}; worst: ${worstLabel?.file} ${worstLabel?.text} ${worstLabel?.clientWidth}/${worstLabel?.scrollWidth}; console errors: ${consoleErrors.length}`,
  );
  if (labelFailures.length > 0) {
    console.error(JSON.stringify(labelFailures, null, 2));
    process.exitCode = 1;
  }
  await prisma.$disconnect();
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
