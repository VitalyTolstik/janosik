import { Logger } from "@nestjs/common";

jest.mock("@/config/env", () => ({
  env: {
    NODE_ENV: "production",
    SMTP_HOST: "",
    SMTP_FROM: "Janosik <no-reply@janosik.local>",
  },
}));
jest.mock("@/common/journal-history.service", () => ({
  recordHistoryEvent: jest.fn(),
}));

import { recordHistoryEvent } from "@/common/journal-history.service";
import { env } from "@/config/env";
import { MailerService } from "./mailer.service";

describe("MailerService without SMTP", () => {
  const email = {
    to: "victim@example.com",
    subject: "Janosik: confirmation code 123456",
    text: "Your verification code is 123456",
    html: "<p>123456</p>",
  };
  const journal = jest.mocked(recordHistoryEvent);

  afterEach(() => {
    jest.restoreAllMocks();
    journal.mockClear();
  });

  it.each(["production", "development", "test"] as const)(
    "logs only suppression and applies the %s outbox policy",
    async (mode) => {
      jest.replaceProperty(env, "NODE_ENV", mode);
      const service = new MailerService();
      const log = jest
        .spyOn(Logger.prototype, "log")
        .mockImplementation(() => undefined);

      await expect(service.send(email)).resolves.toBe(mode === "test");

      expect(service.outbox).toEqual(mode === "production" ? [] : [email]);
      expect(log.mock.calls).toEqual([
        [{ event: "mail_suppressed", code: "smtp_disabled" }],
      ]);
      expect(journal).toHaveBeenCalledTimes(1);
      expect(journal.mock.calls[0][0]).toMatchObject({
        event: "outbound.smtp",
        code: "smtp_disabled",
      });
      const events = JSON.stringify(journal.mock.calls);
      expect(events).not.toContain('"123456"');
      for (const field of Object.values(email)) {
        expect(events).not.toContain(field);
      }
    },
  );

  it("keeps only the latest 50 messages for local inspection", async () => {
    jest.replaceProperty(env, "NODE_ENV", "development");
    const service = new MailerService();
    jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    for (let index = 0; index <= 50; index++) {
      await service.send({ ...email, to: `${index}@example.com` });
    }
    expect(service.outbox).toHaveLength(50);
    expect(service.outbox[0].to).toBe("1@example.com");
    expect(service.outbox.at(-1)?.to).toBe("50@example.com");
  });
});
