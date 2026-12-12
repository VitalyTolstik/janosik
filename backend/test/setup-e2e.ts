if (expect.getState().testPath?.endsWith("journal-coverage.e2e-spec.ts")) {
  // The production transport, credentials policy, delivery queue and SQL are all
  // live. Change only the destination, which must be local to this test.
  jest.doMock("@/config/env", () => {
    const actual =
      jest.requireActual<typeof import("@/config/env")>("@/config/env");
    return {
      ...actual,
      env: {
        ...actual.env,
        get QUEUES_DASHBOARD() {
          return process.env.JOURNAL_TEST_QUEUE_TICKET === "1";
        },
        get JANOSIK_JOURNAL_URL() {
          return process.env.JOURNAL_TEST_ENDPOINT ?? "";
        },
      },
    };
  });
}
import { MailerService } from "@/mailer/mailer.service";

/**
 * `config/env.ts` clears SMTP_* in tests, while registration and email
 * change deliberately refuse to run without a transport (TASK-53). Give
 * every e2e suite a simulated live transport by default: `send()` still
 * lands in the mailer outbox, where the specs read their codes from.
 *
 * Suites that exercise the "no mail" behaviour override the instance getter
 * (see `registration-verification.e2e-spec.ts`).
 */
if (process.env.NODE_ENV === "test") {
  jest.spyOn(MailerService.prototype, "enabled", "get").mockReturnValue(true);
}

/**
 * Most suites create board members through `POST /auth/register` and are
 * not about the mailbox gate. Verify those accounts at creation so an
 * invitation can be accepted; the verification suite clears the flag to
 * exercise the real unverified path.
 */
if (process.env.NODE_ENV === "test") {
  process.env.E2E_AUTO_VERIFY = "1";
}

// Compare real user, agent and operator scenarios with PostgreSQL in CI.
// The standalone journal suite has a stricter, dual-store observer of its own.
const testPath = expect.getState().testPath;
if (
  process.env.JOURNAL_COVERAGE_DIR &&
  testPath &&
  !/journal-(?:coverage|load)\.e2e-spec\.ts$/.test(testPath)
) {
  const { watchRequests } = jest.requireActual<
    typeof import("./support/journal-requests")
  >("./support/journal-requests");
  const observe = watchRequests(testPath);
  jest.doMock("@/common/app-setup", () => {
    const actual =
      jest.requireActual<typeof import("@/common/app-setup")>(
        "@/common/app-setup",
      );
    return {
      ...actual,
      setupApp(...args: Parameters<typeof actual.setupApp>) {
        observe(args[0]);
        actual.setupApp(...args);
      },
    };
  });
}
