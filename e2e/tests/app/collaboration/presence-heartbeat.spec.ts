import { test, expect } from "@/fixtures/collaboration.js";
import { expectPresence } from "@/helpers/collaboration.js";

test("a live tab sends recurring presence heartbeats and leaves cleanly", async ({
  page,
  board,
  partner,
  partnerBrowser,
}) => {
  await board.column("Todo");
  await partner.invite("MEMBER");
  await partner.accept();
  await board.open(page);

  const partnerPage = partnerBrowser.page;
  await partnerPage.clock.install();
  const nextPing = () =>
    partnerPage.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/boards/${board.id}/presence`) &&
        response.ok(),
      { timeout: 10_000 },
    );

  const firstPing = nextPing();
  await partner.openBoard(partnerPage);
  await firstPing;
  await expectPresence(page, 2);

  // Freeze only the partner's clock so waiting for HTTP cannot allow a late ping.
  const partnerTime = await partnerPage.evaluate(() => Date.now());
  await partnerPage.clock.pauseAt(new Date(partnerTime + 1_000));

  // Each advance must trigger a heartbeat that reaches the real backend.
  for (const milliseconds of [21_000, 20_000, 20_000]) {
    const ping = nextPing();
    await partnerPage.clock.fastForward(milliseconds);
    await ping;
  }
  await expectPresence(page, 2);
  await expectPresence(partnerPage, 2);

  await partnerBrowser.context.close();
  await expect(page.getByTestId("people-avatar")).toHaveCount(1, {
    timeout: 20_000,
  });
});
