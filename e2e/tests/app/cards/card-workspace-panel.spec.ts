import { test, expect } from "@/fixtures/board.js";
import { cardDialog, closeCardDialog, openCard } from "@/helpers/history.js";
import { appUrl } from "@/helpers/urls.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8//8/AwAFAgEAmmHRGwAAAABJRU5ErkJggg==",
  "base64",
);

/**
 * RP-03 smoke: the card, its comment target and an image attachment all open
 * inside the shared right panel, without separate working modals.
 */
test("edits a card in the right panel, keeps the board live and cancels delete", async ({
  page,
  board,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const column = await board.column("Workspace");
  await board.card(column, "Panel edit");
  await board.open(page);

  await openCard(page, "Panel edit");
  const dialog = cardDialog(page);
  await expect(dialog).toHaveAttribute("data-workspace-panel");
  await expect(dialog.getByTestId("card-dialog-content")).toBeVisible();
  await test.info().attach("rp03-card-panel-1440-light", {
    body: await page.screenshot({ animations: "disabled" }),
    contentType: "image/png",
  });
  // The board remains visible and interactive beside the panel.
  await expect(page.getByTestId("board-main")).toBeVisible();
  await expect(page.getByTestId("board-workspace")).toHaveAttribute(
    "data-panel-open",
    "true",
  );
  expect(new URL(page.url()).searchParams.get("card")).not.toBeNull();

  await dialog.getByRole("textbox", { name: "Title" }).fill("Panel renamed");
  await closeCardDialog(page);
  await expect(
    page.getByTestId("card-title").filter({ hasText: "Panel renamed" }),
  ).toBeVisible();

  await openCard(page, "Panel renamed");
  await dialog.getByRole("button", { name: "Card actions" }).click();
  await page.getByRole("menuitem", { name: "Delete card" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete this card?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeVisible();
  await expect(
    page.getByTestId("card-title").filter({ hasText: "Panel renamed" }),
  ).toBeVisible();

  // Archive keeps the card panel open so it can be restored right away.
  await dialog.getByRole("button", { name: "Card actions" }).click();
  await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "Send back to board" }),
  ).toBeVisible();
});

test("focuses a direct-linked comment inside the card panel", async ({
  page,
  board,
}) => {
  const column = await board.column("Comments");
  const cardId = await board.card(column, "Comment target");
  const created = await board.api.post(`/api/v1/cards/${cardId}/comments`, {
    data: { text: "Focus this comment" },
  });
  expect(created.status()).toBe(201);
  const { id: commentId } = (await created.json()) as { id: string };

  await board.open(page);
  await page.goto(
    new URL(`board/${board.id}?card=${cardId}&comment=${commentId}`, appUrl)
      .href,
  );

  const dialog = cardDialog(page);
  await expect(dialog).toBeVisible();
  const row = dialog.locator(
    `[data-testid="comment"][data-comment-id="${commentId}"]`,
  );
  await expect(row).toHaveAttribute("data-search-highlight", "true");
  await expect(row).toBeFocused();
});

test("fills the phone viewport under the header in light and dark", async ({
  page,
  board,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const column = await board.column("Mobile");
  await board.card(column, "Phone panel");
  await board.open(page);
  await openCard(page, "Phone panel");

  const dialog = cardDialog(page);
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect(box?.width ?? 0).toBeLessThanOrEqual(390);
  expect(box?.width ?? 0).toBeGreaterThanOrEqual(389);
  const actions = await dialog
    .getByRole("button", { name: "Card actions" })
    .boundingBox();
  expect(
    Math.min(actions?.width ?? 0, actions?.height ?? 0),
  ).toBeGreaterThanOrEqual(44);
  await expect(page.locator("[data-workspace-page]")).toHaveAttribute(
    "inert",
    "",
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBeLessThanOrEqual(1);
  await test.info().attach("rp03-card-panel-390-light", {
    body: await page.screenshot({ animations: "disabled" }),
    contentType: "image/png",
  });

  await page.evaluate(() => {
    localStorage.setItem("janosik-theme", "dark");
    document.documentElement.classList.remove("light");
    document.documentElement.classList.add("dark");
  });
  await test.info().attach("rp03-card-panel-390-dark", {
    body: await page.screenshot({ animations: "disabled" }),
    contentType: "image/png",
  });
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Phone panel",
  );
});

test("keeps a long title readable without an inner scrollbar at narrow widths", async ({
  page,
  board,
}) => {
  const column = await board.column("Titles");
  const title =
    "RP-03 · Открывать карточки, редактор, комментарии и вложения справа";
  const cardId = await board.card(column, title);
  await board.open(page);
  await page.goto(new URL(`board/${board.id}?card=${cardId}`, appUrl).href);

  const dialog = cardDialog(page);
  const input = dialog.getByRole("textbox", { name: "Title" });
  await expect(dialog).toBeVisible();
  for (const width of [390, 768, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(input).toHaveValue(title);
    const metrics = await input.evaluate((element) => ({
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      overflowY: getComputedStyle(element).overflowY,
      inlineOverflowY: element.style.overflowY,
      inlineHeight: element.style.height,
    }));
    expect(
      metrics.overflowY,
      `title overflow at ${width}: ${JSON.stringify(metrics)}`,
    ).toBe("hidden");
    expect(
      metrics.scrollHeight,
      `title clipping at ${width}`,
    ).toBeLessThanOrEqual(metrics.clientHeight + 1);
  }
});

test("opens an image attachment and returns to the same card", async ({
  page,
  board,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const column = await board.column("Files");
  const cardId = await board.card(column, "Preview target");
  const uploaded = await board.api.post(`/api/v1/cards/${cardId}/attachments`, {
    multipart: {
      file: { name: "pixel.png", mimeType: "image/png", buffer: PNG },
    },
  });
  expect(uploaded.status(), await uploaded.text()).toBe(201);
  const { id: attachmentId } = (await uploaded.json()) as { id: string };

  await board.open(page);
  await openCard(page, "Preview target");
  const dialog = cardDialog(page);
  await dialog.getByTestId("card-attachment-open").click();

  const preview = page.getByTestId("attachment-panel");
  await expect(preview).toBeVisible();
  await expect(preview.getByTestId("attachment-preview-image")).toBeVisible();
  await expect(preview.getByRole("img", { name: "pixel.png" })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("attachment")).toBe(attachmentId);

  // Back returns to the same card and hands focus back to the attachment row.
  const row = dialog
    .getByTestId("card-attachment-row")
    .filter({ hasText: "pixel.png" });
  await preview.getByRole("button", { name: "Back", exact: true }).click();
  await expect(dialog).toBeVisible();
  expect(new URL(page.url()).searchParams.get("attachment")).toBeNull();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Preview target",
  );
  await expect(row).toBeFocused();

  // Reload keeps the nested preview and Back still lands on the card.
  await dialog.getByTestId("card-attachment-open").click();
  await expect(preview.getByRole("img", { name: "pixel.png" })).toBeVisible();
  await page.reload();
  await expect(preview.getByRole("img", { name: "pixel.png" })).toBeVisible();
  await preview.getByRole("button", { name: "Back", exact: true }).click();
  await expect(dialog).toBeVisible();
  expect(new URL(page.url()).searchParams.get("attachment")).toBeNull();
});
