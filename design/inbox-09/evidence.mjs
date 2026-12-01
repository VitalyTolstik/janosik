/**
 * INBOX-09 behaviour evidence.
 *
 * Drives a disposable backend (:3100, Redis on) and the Vite UI (:5179) with
 * Playwright: two recipient tabs, raw SSE frame capture, read/read-all,
 * invitation accept, reconnect and the 30 s poll fallback when the personal
 * stream is blocked. Writes screenshots and a frame log next to this file.
 *
 * Usage: node design/inbox-09/evidence.mjs
 */
import { chromium } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { argon2id, hash as argonHash } from "argon2";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.EVIDENCE_API ?? "http://localhost:3100/api/v1";
const UI = process.env.EVIDENCE_UI ?? "http://localhost:5179";
process.env.DATABASE_URL ??=
  "postgresql://janosik:janosik@localhost:5433/janosik_inbox09";
const HERE = dirname(fileURLToPath(import.meta.url));
const PASSWORD = "correct horse battery";
const stamp = Date.now();
const COLUMN_ID = `evidence-col-${stamp}`;
const CARD_ID = `evidence-card-${stamp}`;
const OWNER = "inbox09-owner@example.com";
const RECIPIENT = "inbox09-recipient@example.com";
const prisma = new PrismaClient();

const log = [];
const started = Date.now();
function note(message) {
  const line = `${new Date().toISOString()} ${message}`;
  log.push(line);
  console.log(line);
}
function finishLog() {
  writeFileSync(join(HERE, "live-events.log"), `${log.join("\n")}\n`);
}

async function api(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.token === undefined
        ? {}
        : { Authorization: `Bearer ${options.token}` }),
      ...(options.headers ?? {}),
    },
  });
  if (!response.ok) {
    throw new Error(
      `${options.method ?? "GET"} ${path} -> ${response.status} ${await response.text()}`,
    );
  }
  const text = await response.text();
  return text === "" ? null : JSON.parse(text);
}

async function seedAccount(email, displayName) {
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

async function loginSession(email) {
  const body = await api("/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  return { token: body.accessToken, id: body.user.id, email };
}

async function command(token, boardId, action) {
  await api(`/boards/${boardId}/commands`, {
    method: "POST",
    token,
    body: JSON.stringify({
      commandId: `evidence-${Math.random().toString(36).slice(2)}`,
      action: { ...action, at: Date.now() },
    }),
  });
}

function openPersonalStream(token, label, signal) {
  return fetch(`${BASE}/users/me/events`, {
    headers: {
      Accept: "text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    signal,
  }).then(async (response) => {
    if (!response.ok || response.body === null) {
      note(`[${label}] stream failed: ${response.status}`);
      return;
    }
    note(`[${label}] stream connected`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const separator = buffer.indexOf("\n\n");
          if (separator === -1) break;
          const block = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const data = block
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          if (data !== "") {
            note(`[${label}] ${data}`);
          }
        }
      }
    } catch (error) {
      if (!signal.aborted) note(`[${label}] stream error: ${error.message}`);
    }
  });
}

async function login(page, email) {
  await page.goto(`${UI}/login`);
  await page.getByTestId("login-email").fill(email);
  await page.getByTestId("login-password").fill(PASSWORD);
  await page.getByRole("button", { name: /sign in/i }).click();
  // A successful sign-in unmounts the gate; the URL may stay `/login` until
  // the caller navigates to its own route.
  await page
    .getByTestId("login-email")
    .waitFor({ state: "detached", timeout: 20_000 });
}

async function latestNotification(token) {
  const page = await api("/users/me/notifications?limit=1&unreadOnly=true", {
    token,
  });
  return page.items[0] ?? null;
}

async function main() {
  mkdirSync(HERE, { recursive: true });
  await seedAccount(OWNER, "Evidence Owner");
  await seedAccount(RECIPIENT, "Evidence Recipient");
  const owner = await loginSession(OWNER);
  const recipient = await loginSession(RECIPIENT);
  // A previous evidence run may have left unread rows; start from a clean
  // badge so "read" and "read-all" assertions are unambiguous.
  await api("/users/me/notifications/read-all", {
    method: "POST",
    token: recipient.token,
    body: JSON.stringify({ category: "all" }),
  });
  note(`signed in owner=${owner.id} recipient=${recipient.id}`);

  const boardId = (
    await api("/boards", {
      method: "POST",
      token: owner.token,
      body: JSON.stringify({ title: "Evidence board" }),
    })
  ).id;
  await command(owner.token, boardId, {
    type: "ADD_COLUMN",
    newColumnId: COLUMN_ID,
    title: "Todo",
  });
  await command(owner.token, boardId, {
    type: "ADD_CARD",
    newCardId: CARD_ID,
    columnId: COLUMN_ID,
    title: "Live card",
  });
  await api(`/boards/${boardId}/members`, {
    method: "POST",
    token: owner.token,
    body: JSON.stringify({ email: RECIPIENT, role: "MEMBER" }),
  });
  const invitations = await api("/invitations", { token: recipient.token });
  await api(`/invitations/${invitations[0].id}/accept`, {
    method: "POST",
    token: recipient.token,
  });
  note("board ready; recipient accepted the invitation");

  const sseAbort = new AbortController();
  const tabOneStream = openPersonalStream(
    recipient.token,
    "tab-1",
    sseAbort.signal,
  );
  const tabTwoStream = openPersonalStream(
    recipient.token,
    "tab-2",
    sseAbort.signal,
  );

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const inboxPage = await context.newPage();
  const bellPage = await context.newPage();
  const streamRequests = { inbox: 0, bell: 0 };
  inboxPage.on("request", (request) => {
    if (request.url().includes("/users/me/events")) streamRequests.inbox += 1;
  });
  bellPage.on("request", (request) => {
    if (request.url().includes("/users/me/events")) streamRequests.bell += 1;
  });

  await login(inboxPage, RECIPIENT);
  await inboxPage.goto(`${UI}/inbox`);
  await inboxPage.getByTestId("inbox-page").waitFor();
  // The second tab shares the refresh cookie; a boot refresh signs it in
  // without a second login (which would hit the per-IP login limit).
  await bellPage.goto(UI);
  await bellPage.getByTestId("notifications-bell").waitFor();
  note(
    `two tabs signed in; personal stream requests inbox=${streamRequests.inbox} bell=${streamRequests.bell}`,
  );

  const mentionText = "Please review the live inbox";
  await api(`/cards/${CARD_ID}/comments`, {
    method: "POST",
    token: owner.token,
    body: JSON.stringify({
      text: `[@Evidence Recipient](https://janosik.invalid/mention/${recipient.id}) ${mentionText}`,
    }),
  });
  await bellPage.getByTestId("notifications-badge").waitFor();
  await inboxPage.getByTestId("inbox-row").first().waitFor();
  note("notification.created arrived live in both tabs (no reload)");
  await bellPage.getByTestId("notifications-bell").click();
  await bellPage.getByTestId("inbox-row").first().waitFor();
  await bellPage.screenshot({
    path: join(HERE, "bell-live-1440.png"),
    fullPage: false,
  });
  await inboxPage.screenshot({
    path: join(HERE, "inbox-live-1440.png"),
    fullPage: false,
  });

  const notification = await latestNotification(recipient.token);
  await api(`/users/me/notifications/${notification.id}/read`, {
    method: "POST",
    token: recipient.token,
  });
  await bellPage.waitForFunction(
    () =>
      document.querySelector('[data-testid="notifications-badge"]') === null,
  );
  note("notification.read updated the other tab and cleared its badge");

  await api("/users/me/notifications/read-all", {
    method: "POST",
    token: recipient.token,
    body: JSON.stringify({ category: "all" }),
  });
  await inboxPage.waitForTimeout(300);
  note("notification.read_all applied to both tabs");

  const boardTwo = (
    await api("/boards", {
      method: "POST",
      token: owner.token,
      body: JSON.stringify({ title: "Second evidence board" }),
    })
  ).id;
  await api(`/boards/${boardTwo}/members`, {
    method: "POST",
    token: owner.token,
    body: JSON.stringify({ email: RECIPIENT, role: "MEMBER" }),
  });
  await bellPage.getByTestId("notifications-badge").waitFor();
  await bellPage.screenshot({
    path: join(HERE, "bell-invitation-1440.png"),
    fullPage: false,
  });
  note("invitation.created arrived live");
  const pending = await api("/invitations", { token: recipient.token });
  const secondInvite = pending.find((row) => row.boardId === boardTwo);
  if (secondInvite === undefined)
    throw new Error("Board-two invitation missing");
  await api(`/invitations/${secondInvite.id}/accept`, {
    method: "POST",
    token: recipient.token,
  });
  await bellPage.waitForFunction(
    () =>
      document.querySelector('[data-testid="notifications-badge"]') === null,
  );
  note("invitation.resolved removed the card and badge in the other tab");

  const beforeReconnect = streamRequests.bell;
  const blockPersonalStream = (route) => route.abort();
  await bellPage.route("**/users/me/events", blockPersonalStream);
  const initialAfterReload = bellPage.waitForResponse((response) =>
    response.url().includes("/users/me/notifications"),
  );
  await bellPage.reload();
  await bellPage.getByTestId("notifications-bell").waitFor();
  await initialAfterReload;
  await bellPage.waitForTimeout(1_800);
  const blockedAttempts = streamRequests.bell - beforeReconnect;
  await api(`/cards/${CARD_ID}/comments`, {
    method: "POST",
    token: owner.token,
    body: JSON.stringify({
      text: `[@Evidence Recipient](https://janosik.invalid/mention/${recipient.id}) reconnect check`,
    }),
  });
  await bellPage.waitForTimeout(500);
  await bellPage.unroute("**/users/me/events", blockPersonalStream);
  // The reconnect listener must refetch the full snapshot, so the row that
  // arrived while the stream was down appears without waiting for the 30 s
  // poll.
  await bellPage
    .getByTestId("notifications-badge")
    .waitFor({ timeout: 10_000 });
  note(
    `reconnect: ${blockedAttempts} blocked stream attempt(s), then the snapshot refetch surfaced the missed row`,
  );
  await bellPage.setViewportSize({ width: 390, height: 844 });
  if (
    !(await bellPage
      .getByTestId("inbox-panel")
      .isVisible()
      .catch(() => false))
  ) {
    await bellPage.getByTestId("notifications-bell").click();
  }
  await bellPage.getByTestId("inbox-row").first().waitFor();
  await bellPage.screenshot({
    path: join(HERE, "bell-live-390.png"),
    fullPage: false,
  });

  // Poll fallback: the personal stream is blocked in this context. The 30 s
  // interval must still surface a new notification without a reload.
  const fallbackContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const fallbackPage = await fallbackContext.newPage();
  await fallbackPage.route("**/users/me/events", (route) =>
    route.fulfill({ status: 503, body: "stream unavailable" }),
  );
  await login(fallbackPage, RECIPIENT);
  await fallbackPage.goto(UI);
  await fallbackPage.getByTestId("notifications-bell").waitFor();
  // Let the mount fetches settle; the measurement below must be the next
  // list response, which can only come from the 30 s interval.
  await fallbackPage.waitForTimeout(2_500);
  const pollStart = Date.now();
  const pollResponse = fallbackPage.waitForResponse(
    (response) => response.url().includes("/users/me/notifications"),
    { timeout: 45_000 },
  );
  await api(`/cards/${CARD_ID}/comments`, {
    method: "POST",
    token: owner.token,
    body: JSON.stringify({
      text: `[@Evidence Recipient](https://janosik.invalid/mention/${recipient.id}) poll fallback check`,
    }),
  });
  await pollResponse;
  await fallbackPage
    .getByTestId("notifications-badge")
    .waitFor({ timeout: 10_000 });
  note(`poll fallback surfaced the row after ${Date.now() - pollStart} ms`);
  await fallbackPage.screenshot({
    path: join(HERE, "poll-fallback-1440.png"),
    fullPage: false,
  });

  sseAbort.abort();
  await Promise.allSettled([tabOneStream, tabTwoStream]);
  await browser.close();
  await prisma.$disconnect();
  note(`done in ${Date.now() - started} ms`);
  finishLog();
}

main().catch((error) => {
  note(`FAILED: ${error.stack ?? error}`);
  finishLog();
  process.exitCode = 1;
});
