import { test, expect } from "@/fixtures/collaboration.js";
import { waitForMessage } from "@/helpers/mail.js";
import { mailUrl } from "@/helpers/urls.js";
import type { APIRequestContext } from "@playwright/test";

test.describe.configure({ timeout: 90_000 });

const SUBJECT = "invited";

async function invitationMessages(
  request: APIRequestContext,
  to: string,
  subjectIncludes = SUBJECT,
) {
  const response = await request.get(new URL("api/v1/messages", mailUrl).href);
  expect(response.ok()).toBeTruthy();
  const body = (await response.json()) as {
    messages: Array<{
      ID: string;
      Subject: string;
      To: Array<{ Address: string }>;
    }>;
  };
  return body.messages.filter(
    (message) =>
      message.To.some((recipient) => recipient.Address === to) &&
      message.Subject.includes(subjectIncludes),
  );
}

/** Wait for a letter addressed to `to` whose text contains `contains`. */
async function waitForLetterContaining(
  request: APIRequestContext,
  options: { to: string; subjectIncludes: string; contains: string },
) {
  let text = "";
  await expect
    .poll(
      async () => {
        const messages = await invitationMessages(
          request,
          options.to,
          options.subjectIncludes,
        );
        for (const summary of messages) {
          const detail = await request.get(
            new URL(`api/v1/message/${summary.ID}`, mailUrl).href,
          );
          if (!detail.ok()) continue;
          const payload = (await detail.json()) as { Text: string };
          if (payload.Text.includes(options.contains)) {
            text = payload.Text;
            return true;
          }
        }
        return false;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  return text;
}

/**
 * INBOX-10: an invitation reaches Mailpit as one transactional letter.
 * The letter names the board, the inviter, the role and the viewer expiry and
 * links to `/inbox?tab=invitations` — never an invite token. A repeated invite
 * or accept does not send another one, and an unknown address gets nothing.
 */
test("the invitee receives one invitation letter with a safe inbox link", async ({
  board,
  partner,
  request,
}) => {
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const before = await partner.invitations();

  await partner.invite("VIEWER", expiresAt);
  const message = await waitForMessage(request, {
    to: partner.user.email,
    subjectIncludes: board.title,
  });

  expect(message.subject).toContain(board.title);
  expect(message.text).toContain(board.title);
  expect(message.text).toContain(board.email); // fallback inviter label
  expect(message.text).toContain("Viewer");
  expect(message.text).toContain("Viewer access expires");
  expect(message.text).toContain("/inbox?tab=invitations");
  expect(message.html).toContain("/inbox?tab=invitations");
  expect(message.text).not.toMatch(/token=|invite=|accept=/i);
  expect(message.html).not.toMatch(/token=|invite=|accept=/i);

  // The in-app feed still carries the same pending invitation.
  const after = await partner.invitations();
  expect(after).toEqual([
    ...before,
    expect.objectContaining({
      boardId: board.id,
      role: "VIEWER",
    }),
  ]);
});

test("the address from the letter restores the invitations panel on an empty workspace", async ({
  board,
  partner,
  partnerBrowser,
  request,
}) => {
  await partner.invite();
  const message = await waitForMessage(request, {
    to: partner.user.email,
    subjectIncludes: board.title,
  });
  const href = message.text.match(
    /https?:\/\/[^\s]+\/inbox\?tab=invitations/,
  )?.[0];
  expect(href).toBeDefined();
  // `partnerBrowser` already signed the invitee in for this test.
  const { page } = partnerBrowser;
  await page.goto(href!);
  const panel = page.getByRole("complementary", { name: "Inbox" });
  const tab = panel.getByTestId("inbox-tab-invitations");
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByText(board.title, { exact: true })).toBeVisible();
  await page.reload();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("board-main")).toHaveCount(0);
});

test("a repeated invite and an accept do not send another letter", async ({
  board,
  partner,
  request,
}) => {
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  await partner.invite("VIEWER", expiresAt);
  await waitForMessage(request, {
    to: partner.user.email,
    subjectIncludes: board.title,
  });
  expect(await invitationMessages(request, partner.user.email)).toHaveLength(1);

  // Same pending identity: the deterministic outbox id suppresses a second
  // letter. Give a hypothetical duplicate enough time to reach Mailpit.
  await partner.invite("VIEWER", expiresAt);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect(await invitationMessages(request, partner.user.email)).toHaveLength(1);

  await partner.accept();
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect(await invitationMessages(request, partner.user.email)).toHaveLength(1);
});

test("the e-mail link opens the invitations tab with the board visible", async ({
  board,
  partner,
  partnerBrowser,
  request,
}) => {
  await partner.invite(
    "VIEWER",
    new Date(Date.now() + 86_400_000).toISOString(),
  );
  const message = await waitForMessage(request, {
    to: partner.user.email,
    subjectIncludes: board.title,
  });
  const link = /https?:\/\/\S+/u.exec(message.text)?.[0];
  expect(link).toContain("/inbox?tab=invitations");

  // partnerBrowser is already signed in as the invitee.
  await partnerBrowser.page.goto(link!);
  const url = new URL(partnerBrowser.page.url());
  expect(url.pathname.endsWith("/inbox")).toBe(true);
  expect(url.searchParams.get("tab")).toBe("invitations");
  await expect(
    partnerBrowser.page
      .getByTestId("invitation-row")
      .filter({ hasText: board.title }),
  ).toBeVisible();
});

test("patching a pending invitation role sends the corrected letter", async ({
  board,
  partner,
  request,
}) => {
  await partner.invite("MEMBER");
  await waitForMessage(request, {
    to: partner.user.email,
    subjectIncludes: board.title,
  });

  const patched = await board.api.patch(
    `/api/v1/boards/${board.id}/members/${partner.userId}`,
    { data: { role: "ADMIN" } },
  );
  expect(patched.ok(), await patched.text()).toBe(true);

  const text = await waitForLetterContaining(request, {
    to: partner.user.email,
    subjectIncludes: board.title,
    contains: "Administrator",
  });
  expect(text).toContain('"Administrator"');
  const invitation = (await partner.invitations()).find(
    (row) => row.boardId === board.id,
  );
  expect(invitation?.role).toBe("ADMIN");
});

test("patching a pending VIEWER expiry sends the corrected letter", async ({
  board,
  partner,
  request,
}) => {
  const firstExpiry = new Date("2030-01-01T00:00:00.000Z");
  await partner.invite("VIEWER", firstExpiry.toISOString());
  await waitForMessage(request, {
    to: partner.user.email,
    subjectIncludes: board.title,
  });

  const nextExpiry = new Date("2031-01-01T00:00:00.000Z");
  const patched = await board.api.patch(
    `/api/v1/boards/${board.id}/members/${partner.userId}`,
    { data: { expiresAt: nextExpiry.toISOString() } },
  );
  expect(patched.ok(), await patched.text()).toBe(true);

  const year = String(nextExpiry.getUTCFullYear());
  const text = await waitForLetterContaining(request, {
    to: partner.user.email,
    subjectIncludes: board.title,
    contains: year,
  });
  expect(text).toContain(year);
});

test("a RU recipient gets the Russian letter", async ({
  board,
  partner,
  request,
}) => {
  const updated = await partner.api.patch("/api/v1/users/me", {
    data: { locale: "ru" },
  });
  expect(updated.ok(), await updated.text()).toBe(true);

  await partner.invite("MEMBER");
  const message = await waitForMessage(request, {
    to: partner.user.email,
    subjectIncludes: board.title,
  });

  expect(message.subject).toContain("приглашение на доску");
  expect(message.text).toContain("«Участник»");
  expect(message.text).toContain("/inbox?tab=invitations");
});

test("an unknown address gets no letter", async ({ board, request }) => {
  const unknown = `inbox10-unknown-${Date.now()}@e2e.example`;
  const response = await board.api.post(`/api/v1/boards/${board.id}/members`, {
    data: { email: unknown, role: "MEMBER" },
  });
  expect(response.status()).toBe(201);

  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect(await invitationMessages(request, unknown)).toHaveLength(0);
});
