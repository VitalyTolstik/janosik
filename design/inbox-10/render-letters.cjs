/**
 * Render the built-in INBOX-10 invitation letter (EN/RU) exactly as the
 * backend stages it, for review without a running SMTP stack.
 *
 *   node design/inbox-10/render-letters.cjs
 */
const fs = require("node:fs");
const path = require("node:path");
const { invitationEmail } = require("../../backend/dist/mailer/templates.js");
const {
  invitationExpiryLabel,
} = require("../../backend/dist/invitations/invitation-mail.js");

const here = __dirname;
const expiresAt = new Date("2030-01-01T12:00:00Z");
const vars = {
  board: "Launch board",
  inviter: "alice@example.com",
  role: "VIEWER",
  link: "https://kanban.example.com/inbox?tab=invitations",
};

for (const locale of ["en", "ru"]) {
  const mail = invitationEmail(
    { ...vars, expiresAt: invitationExpiryLabel(expiresAt, locale) },
    locale,
  );
  fs.writeFileSync(
    path.join(here, `letter-${locale}.txt`),
    `Subject: ${mail.subject}\n\n${mail.text}\n`,
  );
  fs.writeFileSync(path.join(here, `letter-${locale}.html`), mail.html);
}
console.log("wrote letter-en.txt/html and letter-ru.txt/html");
