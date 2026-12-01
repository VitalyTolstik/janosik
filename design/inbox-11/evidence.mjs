/**
 * INBOX-11 visual evidence.
 *
 * Seeds a disposable API database with three inbox states (normal,
 * deleted-card legacy, archived board), opens the real `/inbox` page through
 * Vite and captures full-viewport screenshots at 390/768/1440/1920 in EN/RU
 * and light/dark.
 *
 * Usage (from the repo root, with the visual backend and Vite running):
 *   DATABASE_URL=postgresql://janosik:janosik@localhost:5433/janosik_inbox11 \
 *   EVIDENCE_API=http://localhost:3100/api/v1 \
 *   EVIDENCE_UI=http://localhost:5179 \
 *   node design/inbox-11/evidence.mjs
 */
import { PrismaClient } from "@prisma/client";
import { argon2id, hash as argonHash } from "argon2";
import { chromium } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const API = process.env.EVIDENCE_API ?? "http://localhost:3100/api/v1";
const UI = process.env.EVIDENCE_UI ?? "http://localhost:5179";
process.env.DATABASE_URL =
  process.env.EVIDENCE_DATABASE_URL ??
  "postgresql://janosik:janosik@localhost:5433/janosik_inbox11";
const PASSWORD = "correct horse battery";
const STAMP = Date.now();
// Keep repeated evidence runs out of each other's per-IP auth throttle bucket.
const RUN_BUCKET = Math.floor(Date.now() / 60_000) % 200;
const prisma = new PrismaClient();

const WIDTHS = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
];
const THEMES = ["light", "dark"];
const LANGS = ["en", "ru"];

const STATES = ["normal", "deleted", "archived"];

const TEXT = {
  normal: {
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
  },
  deleted: {
    mention: {
      en: {
        title: "You were mentioned",
        body: "Anna Meyer mentioned you on “Legacy pricing”.",
      },
      ru: {
        title: "Вас упомянули",
        body: "Анна Майер упомянула вас в карточке «Legacy pricing».",
      },
    },
    legacyMention: {
      en: {
        title: "You were mentioned",
        body: "Anna Meyer mentioned you in a comment on card “Legacy pricing” on board “Checkout Redesign”.",
      },
      ru: {
        title: "Вас упомянули",
        body: "Анна Майер упомянула вас в комментарии к карточке «Legacy pricing» на доске «Checkout Redesign».",
      },
    },
    blocked: {
      en: {
        title: "Agent blocked",
        body: "The agent is waiting for credentials on “Legacy pricing”.",
      },
      ru: {
        title: "Агент заблокирован",
        body: "Агент ждёт учётные данные в карточке «Legacy pricing».",
      },
    },
  },
  archived: {
    mention: {
      en: {
        title: "You were mentioned",
        body: "Anna Meyer mentioned you on “Launch checklist”.",
      },
      ru: {
        title: "Вас упомянули",
        body: "Анна Майер упомянула вас в карточке «Launch checklist».",
      },
    },
    assigned: {
      en: {
        title: "A card was assigned to you",
        body: "Anna Meyer assigned you “Launch checklist” on the archived board.",
      },
      ru: {
        title: "Вам назначили карточку",
        body: "Анна Майер назначила вам «Launch checklist» на архивной доске.",
      },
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
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": ip,
    },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!response.ok) {
    throw new Error(
      `POST /auth/login -> ${response.status} ${await response.text()}`,
    );
  }
  const body = await response.json();
  const cookies = response.headers.getSetCookie().map((header) => {
    const [pair] = header.split(";");
    const separator = pair.indexOf("=");
    return {
      name: pair.slice(0, separator),
      value: pair.slice(separator + 1),
    };
  });
  return { token: body.accessToken, id: body.user.id, cookies };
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

async function seedState(state, index) {
  const email = `inbox11-visual-${state}-${STAMP}@example.com`;
  const user = await ensureAccount(email, "Mira Sokolova");
  const login = await loginAccount(email, `10.${RUN_BUCKET}.${index + 1}.1`);
  const account = { ...login, id: user.id, email };
  const title =
    state === "normal"
      ? "Website Redesign"
      : state === "deleted"
        ? "Checkout Redesign"
        : "Spring Launch";
  const board = await api("/boards", {
    method: "POST",
    token: account.token,
    body: JSON.stringify({ title }),
  });
  const columnId = randomUUID();
  await command(account.token, board.id, {
    type: "ADD_COLUMN",
    newColumnId: columnId,
    title: state === "archived" ? "Shipped" : "In progress",
  });
  const card = async (cardTitle) => {
    const id = randomUUID();
    await command(account.token, board.id, {
      type: "ADD_CARD",
      newCardId: id,
      columnId,
      title: cardTitle,
    });
    return id;
  };

  const rows = [];
  const add = async (row) => {
    const { text, kind: _kind, ...data } = row;
    const created = await prisma.attentionNotification.create({ data });
    rows.push({ id: created.id, text: text ?? null });
  };
  const base = {
    userId: account.id,
    boardId: board.id,
    readAt: null,
  };

  if (state === "normal") {
    const checkout = await card("Checkout flow copy");
    const empty = await card("Empty states");
    await add({
      ...base,
      type: "comment.mention",
      cardId: checkout,
      commentId: `comment-${randomUUID()}`,
      dedupKey: `comment.mention:normal-${randomUUID()}:${account.id}`,
      title: "You were mentioned",
      body: "Mention in Checkout flow copy",
      createdAt: new Date(Date.now() - 2 * 60_000),
      data: {
        cardId: checkout,
        commentId: "comment-normal",
        actorId: "anna",
        actorName: "Anna Meyer",
        boardTitle: title,
        cardTitle: "Checkout flow copy",
        excerpt:
          "Could you take a look at the empty-state copy, @Mira? The tone feels a little too formal.",
      },
    });
    await add({
      ...base,
      type: "approval.requested",
      dedupKey: `approval.requested:normal-${randomUUID()}:${account.id}`,
      title: TEXT.normal.approval.en.title,
      body: TEXT.normal.approval.en.body,
      createdAt: new Date(Date.now() - 18 * 60_000),
      text: TEXT.normal.approval,
      kind: "normal.approval",
      data: { approvalId: "approval-normal", action: "MOVE_CARD", risk: "low" },
    });
    await add({
      ...base,
      type: "card.assigned",
      cardId: empty,
      dedupKey: `card.assigned:normal-${randomUUID()}:${account.id}`,
      title: TEXT.normal.assigned.en.title,
      body: TEXT.normal.assigned.en.body,
      readAt: new Date(Date.now() - 10 * 60_000),
      createdAt: new Date(Date.now() - 32 * 60_000),
      text: TEXT.normal.assigned,
      kind: "normal.assigned",
      data: { assigneeId: account.id, cardId: empty, actorName: "Anna Meyer" },
    });
  }

  if (state === "deleted") {
    const gone = await card("Legacy pricing");
    await command(account.token, board.id, {
      type: "DELETE_CARD",
      cardId: gone,
    });
    await add({
      ...base,
      type: "comment.mention",
      cardId: gone,
      commentId: `comment-${randomUUID()}`,
      dedupKey: `comment.mention:deleted-a-${randomUUID()}:${account.id}`,
      title: TEXT.deleted.mention.en.title,
      body: TEXT.deleted.mention.en.body,
      createdAt: new Date(Date.now() - 6 * 60_000),
      text: TEXT.deleted.mention,
      kind: "deleted.mention",
      data: {
        cardId: gone,
        commentId: "comment-deleted-a",
        actorId: "anna",
        actorName: "Anna Meyer",
        boardTitle: title,
        cardTitle: "Legacy pricing",
        excerpt: "Can you confirm the old pricing table can be removed, @Mira?",
      },
    });
    // Simulates a pre-migration row: the card lives only in the JSON snapshot.
    await add({
      ...base,
      type: "comment.mention",
      cardId: null,
      commentId: `comment-${randomUUID()}`,
      dedupKey: `comment.mention:deleted-b-${randomUUID()}:${account.id}`,
      title: TEXT.deleted.legacyMention.en.title,
      body: TEXT.deleted.legacyMention.en.body,
      createdAt: new Date(Date.now() - 48 * 60_000),
      text: TEXT.deleted.legacyMention,
      kind: "deleted.legacy",
      data: { cardId: gone, commentId: "comment-deleted-b" },
    });
    await add({
      ...base,
      type: "agent.blocked",
      cardId: gone,
      commentId: `comment-${randomUUID()}`,
      dedupKey: `agent.blocked:deleted-${randomUUID()}:${account.id}`,
      title: TEXT.deleted.blocked.en.title,
      body: TEXT.deleted.blocked.en.body,
      createdAt: new Date(Date.now() - 3 * 60 * 60_000),
      text: TEXT.deleted.blocked,
      kind: "deleted.blocked",
      data: {
        cardId: gone,
        commentId: "comment-deleted-c",
        kind: "blocker",
        agentName: "Atlas",
      },
    });
  }

  if (state === "archived") {
    const launch = await card("Launch checklist");
    await command(account.token, board.id, { type: "ARCHIVE_BOARD" });
    await add({
      ...base,
      type: "comment.mention",
      cardId: launch,
      commentId: `comment-${randomUUID()}`,
      dedupKey: `comment.mention:archived-${randomUUID()}:${account.id}`,
      title: TEXT.archived.mention.en.title,
      body: TEXT.archived.mention.en.body,
      createdAt: new Date(Date.now() - 9 * 60_000),
      text: TEXT.archived.mention,
      kind: "archived.mention",
      data: {
        cardId: launch,
        commentId: "comment-archived",
        actorId: "anna",
        actorName: "Anna Meyer",
        boardTitle: title,
        cardTitle: "Launch checklist",
        excerpt: "The launch checklist is frozen here for reference, @Mira.",
      },
    });
    await add({
      ...base,
      type: "card.assigned",
      cardId: launch,
      dedupKey: `card.assigned:archived-${randomUUID()}:${account.id}`,
      title: TEXT.archived.assigned.en.title,
      body: TEXT.archived.assigned.en.body,
      readAt: new Date(Date.now() - 20 * 60_000),
      createdAt: new Date(Date.now() - 2 * 60 * 60_000),
      text: TEXT.archived.assigned,
      kind: "archived.assigned",
      data: {
        assigneeId: account.id,
        cardId: launch,
        actorName: "Anna Meyer",
      },
    });
  }

  return { state, ...account, boardId: board.id, rows };
}

async function localize(accounts, lang) {
  for (const account of accounts) {
    for (const row of account.rows) {
      if (row.text === null) continue;
      await prisma.attentionNotification.update({
        where: { id: row.id },
        data: {
          title: row.text[lang].title,
          body: row.text[lang].body,
        },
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

async function main() {
  mkdirSync(HERE, { recursive: true });
  const accounts = [];
  for (const [index, state] of STATES.entries()) {
    accounts.push(await seedState(state, index));
  }
  writeFileSync(
    join(HERE, "seed.json"),
    `${JSON.stringify(
      accounts.map(({ token: _token, cookies: _cookies, ...rest }) => rest),
      null,
      2,
    )}\n`,
  );

  const browser = await chromium.launch();
  const measurements = [];
  const consoleErrors = [];

  try {
    for (const [index, account] of accounts.entries()) {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
        reducedMotion: "reduce",
        extraHTTPHeaders: {
          "X-Forwarded-For": `10.${RUN_BUCKET}.${index + 10}.1`,
        },
      });
      const page = await context.newPage();
      page.on("console", (message) => {
        if (message.type() === "error") {
          consoleErrors.push(`${account.state}: ${message.text()}`);
        }
      });
      await login(page, account.email);

      for (const lang of LANGS) {
        await localize(accounts, lang);
        for (const theme of THEMES) {
          for (const viewport of WIDTHS) {
            await page.setViewportSize(viewport);
            await page.goto(`${UI}/inbox?lng=${lang}`, {
              waitUntil: "domcontentloaded",
            });
            await page.evaluate((nextTheme) => {
              const html = document.documentElement;
              // use-theme keeps both classes mutually exclusive; removing the
              // stale light class is what makes the dark palette actually win.
              html.classList.toggle("light", nextTheme === "light");
              html.classList.toggle("dark", nextTheme === "dark");
            }, theme);
            await page
              .locator("#inbox-page-title")
              .waitFor({ state: "visible", timeout: 20_000 })
              .catch(async (error) => {
                console.error(
                  "inbox wait failed",
                  account.state,
                  lang,
                  theme,
                  viewport.width,
                  page.url(),
                  (await page.textContent("body").catch(() => "?"))?.slice(
                    0,
                    300,
                  ),
                );
                throw error;
              });
            await page
              .waitForFunction(
                ({ expectedTitle, expectedTheme }) =>
                  document
                    .querySelector("#inbox-page-title")
                    ?.textContent?.includes(expectedTitle) === true &&
                  document.documentElement.classList.contains(expectedTheme) &&
                  !document.documentElement.classList.contains(
                    expectedTheme === "dark" ? "light" : "dark",
                  ),
                {
                  expectedTitle: lang === "ru" ? "Входящие" : "Inbox",
                  expectedTheme: theme,
                },
                { timeout: 20_000 },
              )
              .catch(async (error) => {
                console.error(
                  "state wait failed",
                  lang,
                  theme,
                  await page.evaluate(() => ({
                    title:
                      document.querySelector("#inbox-page-title")?.textContent,
                    htmlLang: document.documentElement.lang,
                    dark: document.documentElement.classList.contains("dark"),
                    storedLang: localStorage.getItem("janosik-lang"),
                    storedTheme: localStorage.getItem("janosik-theme"),
                    body: document.body.textContent?.slice(0, 200),
                  })),
                );
                throw error;
              });
            await page.waitForFunction(
              () =>
                document.querySelectorAll('[data-testid="inbox-row"]').length >
                0,
              undefined,
              { timeout: 20_000 },
            );
            await page.evaluate(() => document.fonts.ready);
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.waitForTimeout(150);

            const path = join(
              HERE,
              `${account.state}-${viewport.width}-${theme}-${lang}.png`,
            );
            await page.screenshot({
              path,
              fullPage: false,
              animations: "disabled",
            });

            const metrics = await page.evaluate(() => {
              const rows = [
                ...document.querySelectorAll('[data-testid="inbox-row"]'),
              ];
              return {
                docOverflow:
                  document.documentElement.scrollWidth -
                  document.documentElement.clientWidth,
                htmlClasses: document.documentElement.className,
                bodyBackground: getComputedStyle(document.body).backgroundColor,
                surfaceBackground: getComputedStyle(
                  document.querySelector('[data-testid="inbox-panel"]') ??
                    document.body,
                ).backgroundColor,
                rowCount: rows.length,
                cardDeleted: document.querySelectorAll(
                  '[data-testid="inbox-card-deleted"]',
                ).length,
                boardArchived: document.querySelectorAll(
                  '[data-testid="inbox-board-archived"]',
                ).length,
                cardLinks: document.querySelectorAll(
                  '[data-testid="inbox-row-link"][href*="card="]',
                ).length,
                rows: rows.map((row) => ({
                  text: row.textContent?.replace(/\s+/g, " ").trim() ?? "",
                  hasLink: row.querySelector("a") !== null,
                })),
              };
            });
            measurements.push({
              state: account.state,
              width: viewport.width,
              height: viewport.height,
              theme,
              lang,
              file: path.slice(HERE.length + 1),
              ...metrics,
            });
          }
        }
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }

  writeFileSync(
    join(HERE, "measurements.json"),
    `${JSON.stringify({ captures: measurements, consoleErrors }, null, 2)}\n`,
  );
  console.log(
    `captured ${measurements.length} screenshots; console errors: ${consoleErrors.length}`,
  );
  await prisma.$disconnect();
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
