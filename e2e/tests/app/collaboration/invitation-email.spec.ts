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
    messages: Array<{ Subject: string; To: Array<{ Address: string }> }>;
  };
  return body.messages.filter(
    (message) =>
      message.To.some((recipient) => recipient.Address === to) &&
      message.Subject.includes(subjectIncludes),
  );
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

test("an unknown address gets no letter", async ({ board, request }) => {
  const unknown = `inbox10-unknown-${Date.now()}@e2e.example`;
  const response = await board.api.post(`/api/v1/boards/${board.id}/members`, {
    data: { email: unknown, role: "MEMBER" },
  });
  expect(response.status()).toBe(201);

  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect(await invitationMessages(request, unknown)).toHaveLength(0);
});
