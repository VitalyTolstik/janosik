import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { LIMITS, type AttachmentDto } from "@janosik/shared";
import { fromMarkdown } from "mdast-util-from-markdown";

import { api } from "@/api/client";
import { resetInboxSummary } from "@/utils/inbox-summary-events";
import { attachmentIdFromUrl } from "@/utils/embedAttachments";
import { desktopPanel, fixture, openDesktop } from "./card-test-fixture";

const invoke = vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop");
  vi.stubEnv("VITE_API_URL", "/api/v1");
  return vi.fn();
});
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/utils/client-transport", () => import("./transport"));
vi.mock("@/utils/browser-diagnostics", () => import("./local-errors"));
vi.mock("@/utils/failure-diagnostics", () => import("./local-errors"));
vi.mock("@/pwa/register-sw", () => import("./local-errors"));

afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  resetInboxSummary();
  api.clearAccessToken();
  invoke.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const files = "/api/v1/cards/task/attachments";
const media = "/api/v1/attachments/";

it("resolves an attachment destination normalized by the Markdown parser", () => {
  const parsed = fromMarkdown(
    String.raw`[Download](/api/v1/attach&#109;ents&sol;demo\_file\/content)`,
  );
  const paragraph = parsed.children[0];
  expect(paragraph?.type).toBe("paragraph");
  const link =
    paragraph?.type === "paragraph" ? paragraph.children[0] : undefined;
  expect(link?.type).toBe("link");
  expect(attachmentIdFromUrl(link?.type === "link" ? link.url : null)).toBe(
    "demo_file",
  );
});
const photo: AttachmentDto = {
  id: "img-1",
  cardId: "task",
  fileName: "photo.png",
  mimeType: "image/png",
  sizeBytes: 3,
  uploadedById: "user-1",
  createdAt: 1,
  transcodeStatus: "none",
  hasPoster: false,
  hasThumbnail: true,
};

function trackBlobUrls() {
  let sequence = 0;
  const createObjectURL = vi.fn(() => "blob:local-" + ++sequence);
  const revokeObjectURL = vi.fn();
  vi.stubGlobal(
    "URL",
    Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }),
  );
  return { createObjectURL, revokeObjectURL };
}

it("keeps a pending delete in its card when workflow covers it", async () => {
  const user = userEvent.setup();
  await openDesktop(fixture().handle);
  fireEvent.click(screen.getByTestId("card-title"));
  const card = within(await desktopPanel());
  await user.click(await card.findByRole("button", { name: "Card actions" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Delete card" }),
  );
  const prompt = await card.findByRole("group", { name: "Delete this card?" });
  fireEvent.click(screen.getByTestId("board-settings-trigger"));
  const workflow = await desktopPanel("desktop-workflow-panel");
  const expand = screen.queryByTestId("filter-search-expand");
  if (expand) fireEvent.click(expand);
  fireEvent.change(await screen.findByTestId("filter-search-input"), {
    target: { value: "Local" },
  });
  expect(workflow).not.toHaveTextContent("Delete this card?");
  expect(prompt).not.toBeVisible();
});

it("replays one multipart upload, previews, downloads and deletes the file without a public URL", async () => {
  const server = fixture();
  const user = userEvent.setup();
  const { revokeObjectURL } = trackBlobUrls();
  const filesSaved: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    filesSaved.push(this.download + " " + this.href);
  });
  const writes: RequestInit[] = [];
  const reads: string[] = [];
  let uploaded = false;
  let deleted = false;
  await openDesktop(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === files) {
      if (init?.method === "POST") {
        writes.push(init);
        uploaded = true;
        if (writes.length === 1) throw new TypeError("Lost upload reply");
        return Response.json(photo, { status: 201 });
      }
      const live = uploaded && !deleted;
      return Response.json(live && !url.search ? [photo] : [], {
        headers: {
          "X-Attachment-Count": String(
            LIMITS.attachmentsPerCard - Number(!live),
          ),
        },
      });
    }
    if (url.pathname === media + photo.id && init?.method === "DELETE") {
      deleted = true;
      return Response.json({ status: "ok" });
    }
    if (url.pathname.startsWith(media)) {
      reads.push(url.pathname);
      if (
        !new Headers(init?.headers)
          .get("Authorization")
          ?.startsWith("Bearer ") ||
        init?.credentials !== "omit" ||
        init.redirect !== "error"
      )
        return new Response(null, { status: 401 });
      return new Response("png", {
        headers: {
          "Content-Type": photo.mimeType,
          "Content-Disposition": "attachment; filename*=UTF-8''checked.png",
        },
      });
    }
    return server.handle(input, init);
  });
  fireEvent.click(screen.getByTestId("card-title"));
  const card = within(await desktopPanel());
  await card.findByTestId("card-attachments-empty");
  await user.upload(
    screen.getByTestId("card-attachments-input"),
    new File(["png"], photo.fileName, { type: photo.mimeType }),
  );
  const row = within(await screen.findByTestId("card-attachment-row"));
  const thumbnail = await row.findByAltText(photo.fileName);
  const thumbnailUrl = thumbnail.getAttribute("src");
  expect(thumbnailUrl).toMatch(/^blob:/u);
  expect(writes).toHaveLength(2);
  const key = new Headers(writes[0].headers).get("Idempotency-Key");
  expect(key).toBeTruthy();
  expect(new Headers(writes[1].headers).get("Idempotency-Key")).toBe(key);
  expect(writes[1].body).toBe(writes[0].body);
  expect((writes[0].body as FormData).get("file")).toMatchObject({
    name: photo.fileName,
    size: 3,
  });
  expect(screen.getAllByTestId("card-attachment-row")).toHaveLength(1);
  expect(screen.getByTestId("card-attachments-upload")).toBeDisabled();
  await user.click(row.getByTestId("card-attachment-open"));
  const preview = within(await desktopPanel("attachment-panel"));
  const previewUrl = (await preview.findByAltText(photo.fileName)).getAttribute(
    "src",
  );
  expect(previewUrl).toMatch(/^blob:/u);
  await user.click(preview.getByRole("button", { name: "Back" }));
  const returned = within(await desktopPanel());
  const file = within(await returned.findByTestId("card-attachment-row"));
  expect(revokeObjectURL).toHaveBeenCalledWith(previewUrl);
  await user.click(file.getByRole("button", { name: "Download" }));
  await waitFor(() =>
    expect(filesSaved).toEqual([expect.stringMatching(/^checked\.png blob:/u)]),
  );
  expect(reads).toEqual(
    // Back remounts the attachment row and loads its thumbnail again.
    ["thumbnail", "content", "thumbnail", "content"].map(
      (kind) => media + photo.id + "/" + kind,
    ),
  );
  await user.click(file.getByRole("button", { name: "Delete file" }));
  const confirmation = within(
    await returned.findByRole("group", { name: "Delete this file?" }),
  );
  await user.click(confirmation.getByRole("button", { name: "Delete file" }));
  await returned.findByTestId("card-attachments-empty");
  expect(deleted).toBe(true);
  expect(screen.getByTestId("card-attachments-upload")).toBeEnabled();
  expect(revokeObjectURL).toHaveBeenCalledWith(thumbnailUrl);
  await waitFor(
    () =>
      expect(revokeObjectURL).toHaveBeenCalledWith(filesSaved[0].split(" ")[1]),
    { timeout: 3000 },
  );
  expect(invoke).not.toHaveBeenCalled();
});

it("downloads a markdown link under the authenticated name, never its label or an unsafe header", async () => {
  const server = fixture();
  const { revokeObjectURL } = trackBlobUrls();
  const saved: { name: string; url: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push({ name: this.download, url: this.href });
  });
  server.boards.get("b")!.cards.task.description =
    "[run.cmd](/api/v1/attachments/document/content)";
  let name: string | null = null;
  await openDesktop(async (input, init) => {
    if (new URL(String(input)).pathname === media + "document/content") {
      const headers = new Headers({ "Content-Type": "text/plain" });
      if (name)
        headers.set(
          "Content-Disposition",
          "attachment; filename*=UTF-8''" + name,
        );
      return new Response("note", { headers });
    }
    return server.handle(input, init);
  });
  fireEvent.click(screen.getByTestId("card-title"));
  const card = within(await desktopPanel());
  const link = await card.findByText("run.cmd");
  for (const [encoded, expected] of [
    [encodeURIComponent("План 1.txt"), "План 1.txt"],
    [null, "attachment.bin"],
    ["%ZZ.txt", "attachment.bin"],
    ["..%2Flog.txt", "attachment.bin"],
    ["unsafe.cmd", "attachment.bin"],
    ["CON.txt", "attachment.bin"],
    ["a%E2%80%AEtxt.txt", "attachment.bin"],
  ] as const) {
    name = encoded;
    const index = saved.length;
    fireEvent.click(link);
    await waitFor(() => expect(saved[index]?.name).toBe(expected));
  }
  await waitFor(
    () => {
      for (const { url } of saved) {
        expect(revokeObjectURL).toHaveBeenCalledWith(url);
      }
    },
    { timeout: 3000 },
  );
});

it("does not retry a rejected upload or reuse its key for another file", async () => {
  const server = fixture();
  const keys: (string | null)[] = [];
  await openDesktop(async (input, init) => {
    if (new URL(String(input)).pathname === files && init?.method === "POST") {
      keys.push(new Headers(init.headers).get("Idempotency-Key"));
      return Response.json(
        { message: "Attachment too large" },
        { status: 413 },
      );
    }
    return server.handle(input, init);
  });
  fireEvent.click(screen.getByTestId("card-title"));
  const card = within(await desktopPanel());
  const input = await card.findByTestId("card-attachments-input");
  for (const name of ["large.pdf", "another.pdf"]) {
    fireEvent.change(input, { target: { files: [new File(["pdf"], name)] } });
    await waitFor(() =>
      expect(screen.getByTestId("card-attachments-upload")).toBeEnabled(),
    );
  }
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBeTruthy();
  expect(keys[0]).not.toBe(keys[1]);
  expect(screen.queryByTestId("card-attachment-row")).toBeNull();
  expect(screen.getAllByText(/limit is 25 MB/u).length).toBeGreaterThan(0);
});

it("uses a single authenticated blob for the inline editor and lightbox until the card closes", async () => {
  const server = fixture();
  server.boards.get("b")!.cards.task.description =
    "![Diagram](/api/v1/attachments/inline-image/content)";
  const { createObjectURL, revokeObjectURL } = trackBlobUrls();
  // jsdom does not decode images. Keep MDXEditor's real preview resolver.
  vi.stubGlobal(
    "Image",
    class {
      onload?: () => void;
      set src(value: string) {
        if (value.startsWith("blob:")) queueMicrotask(() => this.onload?.());
      }
    },
  );
  let reads = 0;
  await openDesktop(async (input, init) => {
    if (new URL(String(input)).pathname === media + "inline-image/content") {
      if (
        !new Headers(init?.headers).get("Authorization")?.startsWith("Bearer ")
      )
        return new Response(null, { status: 401 });
      reads++;
      return new Response("png", { headers: { "Content-Type": "image/png" } });
    }
    return server.handle(input, init);
  });
  fireEvent.click(screen.getByTestId("card-title"));
  const card = within(await desktopPanel());
  const image = await card.findByAltText("Diagram");
  const url = image.getAttribute("src");
  expect(url).toMatch(/^blob:/u);
  fireEvent.doubleClick(image);
  const box = within(await desktopPanel("attachment-lightbox"));
  expect(box.getByRole("img")).toHaveAttribute("src", url);
  fireEvent.click(box.getByTestId("attachment-lightbox-close"));
  expect(reads).toBe(1);
  expect(createObjectURL).toHaveBeenCalledOnce();
  expect(revokeObjectURL).not.toHaveBeenCalledWith(url);
  fireEvent.click(card.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith(url));
});

it("reopens unused uploads and focuses the same image after leaving its preview", async () => {
  const server = fixture();
  const user = userEvent.setup();
  trackBlobUrls();
  await openDesktop(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === files)
      return Response.json(url.searchParams.has("detached") ? [photo] : []);
    if (url.pathname === `${media}${photo.id}/content`)
      return new Response(new Blob(["png"], { type: "image/png" }));
    return server.handle(input, init);
  });
  await user.click(screen.getByTestId("card-title"));
  const original = within(await desktopPanel());
  await user.click(await original.findByText(/Unused uploads/u));
  await user.click(original.getByRole("button", { name: photo.fileName }));
  const preview = within(await desktopPanel("attachment-panel"));
  expect(await preview.findByAltText(photo.fileName)).toBeVisible();
  await user.click(preview.getByRole("button", { name: "Back" }));

  const returned = within(await desktopPanel());
  await waitFor(() =>
    expect(returned.getByTestId("card-detached-attachments")).toHaveAttribute(
      "open",
    ),
  );
  expect(returned.getByRole("button", { name: photo.fileName })).toHaveFocus();
});

it("opens video by id only on a user click, including a real markdown directive", async () => {
  const server = fixture();
  const user = userEvent.setup();
  const video = {
    ...photo,
    id: "clip-1",
    fileName: "clip.mp4",
    mimeType: "video/mp4",
    hasThumbnail: false,
  };
  server.boards.get("b")!.cards.task.description = [
    '::video{src="/api/v1/attachments/inline-clip/content"}',
    '::video{src="https://example.invalid/api/v1/attachments/remote/content"}',
    '::video{src="/api/v1/attachments/../content"}',
  ].join("\n\n");
  const requests: string[] = [];
  await openDesktop(async (input, init) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    if (url.pathname === files)
      return Response.json([
        url.search
          ? { ...video, id: "detached-clip", fileName: "removed.mp4" }
          : video,
      ]);
    return server.handle(input, init);
  });
  fireEvent.click(screen.getByTestId("card-title"));
  const card = within(await desktopPanel());
  const row = await card.findByTestId("card-attachment-open");
  const inline = await screen.findByRole("button", {
    name: "Open video in system player",
  });
  expect(document.querySelector("video")).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(row);
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("open_video", {
      attachmentId: video.id,
    }),
  );
  const detached = screen.getByTestId("card-detached-attachments");
  await user.click(within(detached).getByText(/Unused uploads/u));
  await user.click(
    within(detached).getByRole("button", {
      name: "Copy attachment reference for removed.mp4",
    }),
  );
  expect(await navigator.clipboard.readText()).toBe(
    media + "detached-clip/content",
  );
  await user.click(screen.getByText("removed.mp4"));
  await waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith("open_video", {
      attachmentId: "detached-clip",
    }),
  );
  invoke.mockRejectedValueOnce(new Error("Native details"));
  fireEvent.click(inline);
  await screen.findByText("Could not open the video in the system player");
  expect(invoke).toHaveBeenLastCalledWith("open_video", {
    attachmentId: "inline-clip",
  });
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(screen.queryByText("Native details")).toBeNull();
  expect(
    requests.some(
      (path) => path.startsWith(media) || path.endsWith("/members"),
    ),
  ).toBe(false);
  expect(document.querySelector("video")).toBeNull();
});
