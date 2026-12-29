import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  LIMITS,
  mentionHref,
  mentionMarkdown,
  type AttentionNotificationDto,
  type CommentDto,
} from "@janosik/shared";

import { api } from "@/api/client";
import { clearCommentDrafts } from "@/components/board/use-comment-draft";
import { resetInboxSummary } from "@/utils/inbox-summary-events";
import { localTransport } from "@/utils/transport-readiness";
import { desktopPanel, fixture, openDesktop } from "./card-test-fixture";
import { lifecycle, Recovery, type Draft } from "./lifecycle";
import type { Invoke } from "./notifications";
import type { CommentEditDraft } from "@/utils/transport-readiness";

vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop");
  vi.stubEnv("VITE_API_URL", "/api/v1");
});
vi.mock("@/utils/client-transport", () => import("./transport"));
vi.mock("@/utils/browser-diagnostics", () => import("./local-errors"));
vi.mock("@/utils/failure-diagnostics", () => import("./local-errors"));
vi.mock("@/pwa/register-sw", () => import("./local-errors"));

// Keep the real composer, mention picker and keyboard handlers. Only replace
// the rich text engine which cannot edit a browser selection in jsdom.
vi.mock("@mdxeditor/editor", async (original) => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    ...(await original<typeof import("@mdxeditor/editor")>()),
    MDXEditor: forwardRef(function Editor(
      {
        markdown,
        onChange,
        readOnly,
      }: {
        markdown: string;
        onChange?: (text: string) => void;
        readOnly?: boolean;
      },
      ref,
    ) {
      useImperativeHandle(ref, () => ({
        focus: vi.fn(),
        setMarkdown: vi.fn(),
        insertMarkdown: (value: string) => onChange?.(markdown + value),
      }));
      return readOnly ? (
        <p>{markdown}</p>
      ) : (
        <input
          data-testid="mock-mdx-input"
          value={markdown}
          onChange={(event) => onChange?.(event.target.value)}
        />
      );
    }),
  };
});

afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  clearCommentDrafts();
  resetInboxSummary();
  api.clearAccessToken();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const inbox = "/api/v1/users/me/notifications";
const comments = "/api/v1/cards/task/comments";

it("recovers an unsent edit and kind on restart without publishing on quit", async () => {
  const server = fixture();
  const comment: CommentDto = {
    id: "existing-comment",
    cardId: "task",
    authorId: "user-1",
    actorType: "human",
    kind: "note",
    text: "Published text",
    createdAt: 1,
  };
  server.seedComments("task", [comment]);
  let rejectPatch = false;
  let patches = 0;
  const handle: typeof fetch = (input, init) => {
    if (
      new URL(String(input)).pathname === "/api/v1/comments/existing-comment" &&
      init?.method === "PATCH"
    ) {
      patches++;
      if (rejectPatch)
        return Promise.resolve(
          Response.json({ code: "version_conflict" }, { status: 409 }),
        );
    }
    return server.handle(input, init);
  };
  let disk: Draft[] = [];
  const answers: unknown[] = [];
  const invoke: Invoke = async <T,>(
    name: string,
    args?: Parameters<Invoke>[1],
  ) => {
    if (name === "desktop_drafts") {
      if (args && "update" in args && Array.isArray(args.update)) {
        disk = structuredClone(args.update);
      }
      return structuredClone(disk) as T;
    }
    if (args && "action" in args) answers.push(args.action);
    return undefined as T;
  };
  const attach = () => {
    const recovery = new Recovery(invoke, vi.fn());
    const session = lifecycle(
      localTransport!,
      recovery,
      invoke,
      vi.fn(),
      vi.fn(),
    );
    onTestFinished(session.dispose);
    return { session, recovery };
  };
  const edit = async () => {
    const row = within(await screen.findByTestId("comment"));
    fireEvent.click(row.getByTestId("comment-edit"));
    return { row, input: await row.findByRole("textbox") };
  };
  await openDesktop(handle);
  fireEvent.click(screen.getByTestId("card-title"));
  const first = await edit();
  fireEvent.change(first.input, { target: { value: "Private revision" } });
  fireEvent.click(first.row.getByTestId("comment-edit-kind"));
  fireEvent.click(
    await screen.findByTestId("comment-edit-kind-option-question"),
  );
  // Even typing before the native listener finishes binding must be retained.
  const { session } = attach();
  await act(() =>
    session.handle({ type: "prepare", id: "quit", goal: "quit" }),
  );
  expect(answers.at(-1)).toEqual({ type: "answer", id: "quit", saved: true });
  expect(patches).toBe(0);
  expect(server.commentsByCard.get("task")?.[0].text).toBe("Published text");
  expect(disk).toEqual([
    {
      field: "commentEdit",
      cardId: "task",
      commentId: comment.id,
      text: "Private revision",
      kind: "question",
      base: { text: "Published text", kind: "note" },
    },
  ]);
  session.dispose();
  cleanup();
  server.closeEvents("b");

  const restarted = attach();
  await openDesktop(handle);
  fireEvent.click(screen.getByTestId("card-title"));
  const restored = await edit();
  expect(restored.input).toHaveValue("Private revision");
  expect(restored.row.getByTestId("comment-edit-kind")).toHaveTextContent(
    "Question",
  );
  rejectPatch = true;
  fireEvent.click(restored.row.getByTestId("comment-edit-save"));
  await waitFor(() =>
    expect(restored.row.getByTestId("comment-edit-save")).toBeEnabled(),
  );
  expect(patches).toBe(1);
  expect(disk).toHaveLength(1);
  rejectPatch = false;
  fireEvent.click(restored.row.getByTestId("comment-edit-save"));
  await waitFor(() =>
    expect(server.commentsByCard.get("task")?.[0]).toMatchObject({
      text: "Private revision",
      kind: "question",
    }),
  );
  await waitFor(() => expect(disk).toEqual([]));

  const cancelled = await edit();
  fireEvent.change(cancelled.input, { target: { value: "Discard this edit" } });
  await restarted.recovery.flush();
  expect(disk).toHaveLength(1);
  fireEvent.click(cancelled.row.getByTestId("comment-edit-cancel"));
  await restarted.recovery.flush();
  expect(disk).toEqual([]);
  expect(patches).toBe(2);
});

async function reopenCommentEdit(
  edit: CommentEditDraft,
  published: Pick<CommentDto, "text" | "kind">,
  patchResponse?: (body: Record<string, unknown>) => Response | undefined,
) {
  const server = fixture();
  const live: CommentDto = {
    id: edit.commentId,
    cardId: edit.cardId,
    authorId: "user-1",
    actorType: "human",
    createdAt: 1,
    ...published,
  };
  server.seedComments(edit.cardId, [live]);
  let disk: Draft[] = [edit];
  const invoke: Invoke = async <T,>(
    _name: string,
    args?: Parameters<Invoke>[1],
  ) => {
    if (args && "update" in args && Array.isArray(args.update)) {
      disk = structuredClone(args.update);
    }
    return structuredClone(disk) as T;
  };
  const recovery = new Recovery(invoke, vi.fn());
  const session = lifecycle(
    localTransport!,
    recovery,
    invoke,
    vi.fn(),
    vi.fn(),
  );
  onTestFinished(session.dispose);
  const patches: Record<string, unknown>[] = [];
  await openDesktop((input, init) => {
    if (
      init?.method === "PATCH" &&
      new URL(String(input)).pathname === `/api/v1/comments/${edit.commentId}`
    ) {
      const body = JSON.parse(String(init.body));
      patches.push(body);
      const override = patchResponse?.(body);
      if (override) return Promise.resolve(override);
    }
    return server.handle(input, init);
  });
  fireEvent.click(screen.getByTestId("card-title"));
  const row = within(await screen.findByTestId("comment"));
  fireEvent.click(row.getByTestId("comment-edit"));
  return {
    row,
    patches,
    recovery,
    saved: () => server.commentsByCard.get(edit.cardId)?.[0],
  };
}

const draftIdentity = {
  field: "commentEdit" as const,
  cardId: "task",
  commentId: "existing",
};

it("merges a recovered kind-only draft with published text whose attachment link was removed", async () => {
  const { row, patches, saved } = await reopenCommentEdit(
    {
      ...draftIdentity,
      text: "[Attachment](/api/v1/attachments/sample/content)",
      kind: "question",
      base: { kind: "note" },
    },
    { text: "Attachment removed", kind: "note" },
  );
  expect(await row.findByRole("textbox")).toHaveValue("Attachment removed");
  fireEvent.click(row.getByTestId("comment-edit-save"));
  await waitFor(() =>
    expect(saved()).toMatchObject({
      text: "Attachment removed",
      kind: "question",
    }),
  );
  expect(patches).toEqual([{ kind: "question", expectedKind: "note" }]);
});

it("merges a recovered text-only draft with the current published kind", async () => {
  const { row, patches, saved } = await reopenCommentEdit(
    {
      ...draftIdentity,
      text: "My revision",
      kind: "note",
      base: { text: "Original text" },
    },
    { text: "Original text", kind: "evidence" },
  );
  expect(await row.findByRole("textbox")).toHaveValue("My revision");
  expect(row.getByTestId("comment-edit-kind")).toHaveTextContent("Evidence");
  fireEvent.click(row.getByTestId("comment-edit-save"));
  await waitFor(() =>
    expect(saved()).toMatchObject({ text: "My revision", kind: "evidence" }),
  );
  expect(patches).toEqual([
    { text: "My revision", expectedText: "Original text" },
  ]);
});

it.each([
  { base: { text: "Original text" }, message: /same field changed/ },
  { base: undefined, message: /older draft does not record/ },
])(
  "requires review when the baseline is stale or unavailable ($message)",
  async ({ base, message }) => {
    const { row, patches } = await reopenCommentEdit(
      { ...draftIdentity, text: "My revision", kind: "note", base },
      { text: "Published later", kind: "note" },
    );
    expect(await row.findByText(message)).toBeVisible();
    expect(row.getByText("Published later")).toBeVisible();
    expect(row.getByText("My revision")).toBeVisible();
    expect(row.getByTestId("comment-edit-save")).toBeDisabled();
    expect(patches).toEqual([]);
    fireEvent.click(
      row.getByRole("button", { name: "Continue editing with my draft" }),
    );
    expect(await row.findByRole("textbox")).toHaveValue("My revision");
    fireEvent.click(row.getByTestId("comment-edit-save"));
    await waitFor(() =>
      expect(patches).toEqual([
        { text: "My revision", expectedText: "Published later" },
      ]),
    );
  },
);

it("requires a fresh review for each concurrent edit before publishing a draft", async () => {
  let published = "Changed during save";
  const { row, patches, recovery, saved } = await reopenCommentEdit(
    {
      ...draftIdentity,
      text: "My revision",
      kind: "note",
      base: { text: "Original text" },
    },
    { text: "Original text", kind: "note" },
    (body) =>
      body.expectedText === published
        ? undefined
        : Response.json(
            { code: "comment_edit_conflict", text: published, kind: "status" },
            { status: 409 },
          ),
  );
  await row.findByRole("textbox");
  fireEvent.click(row.getByTestId("comment-edit-save"));
  expect(await row.findByText("Changed during save")).toBeVisible();
  expect(row.getByTestId("comment-edit-save")).toBeDisabled();
  expect(patches).toEqual([
    { text: "My revision", expectedText: "Original text" },
  ]);
  expect(recovery.list()).toMatchObject([
    { text: "My revision", base: { text: "Original text" } },
  ]);

  const acceptDraft = async () => {
    fireEvent.click(
      row.getByRole("button", { name: "Continue editing with my draft" }),
    );
    expect(await row.findByRole("textbox")).toHaveValue("My revision");
    fireEvent.click(row.getByTestId("comment-edit-save"));
  };
  // Another editor publishes again while the first conflict is on screen.
  published = "Changed a second time";
  await acceptDraft();
  expect(await row.findByText(published)).toBeVisible();
  expect(row.getByText("My revision")).toBeVisible();
  expect(row.getByTestId("comment-edit-save")).toBeDisabled();
  expect(patches).toHaveLength(2);
  expect(patches[1]).toEqual({
    text: "My revision",
    expectedText: "Changed during save",
  });

  await acceptDraft();
  await waitFor(() => expect(saved()?.text).toBe("My revision"));
  expect(patches).toHaveLength(3);
  expect(patches[2]).toEqual({ text: "My revision", expectedText: published });
  expect(recovery.list()).toEqual([]);
});

// The web fake handles persistence. Desktop also gets a board frame after
// the commit, independently of when the caller receives its HTTP response.
function publishActivity(
  server: ReturnType<typeof fixture>,
  kind:
    | "attachment_updated"
    | "attachment_deleted"
    | "comment_added"
    | "comment_updated"
    | "comment_deleted",
  subject: string,
  id = kind + "-" + subject,
) {
  server.publishActivity("b", {
    type: "activity",
    boardId: "b",
    cardId: "task",
    actorId: "user-1",
    actorType: "human",
    at: Date.now(),
    kind,
    id,
    ...(kind.startsWith("comment_")
      ? { commentId: subject, detail: subject }
      : {}),
  });
}

it("keeps cancelled uploads reachable after restart and never deletes a file that became referenced", async () => {
  const server = fixture();
  const file = (id: string, isInline = true) => ({
    id,
    isInline,
    cardId: "task",
    uploadedById: "user-1",
    fileName: id + ".txt",
    mimeType: "text/plain",
    sizeBytes: 4,
    createdAt: 1,
    hasThumbnail: false,
    hasPoster: false,
    transcodeStatus: "none",
  });
  const unused = Array.from({ length: LIMITS.attachmentsPerCard - 1 }, (_, i) =>
    file("old-" + i, i !== 0),
  );
  let total = unused.length;
  const deletes: string[] = [];
  const handle: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/v1/cards/task/attachments") {
      if (init?.method === "POST" && url.search === "?inline=1") {
        const row = file("draft");
        unused.unshift(row);
        total++;
        publishActivity(server, "attachment_updated", row.id);
        return Response.json(row, { status: 201 });
      }
      return Response.json(url.search ? unused : [], {
        headers: { "X-Attachment-Count": String(total) },
      });
    }
    if (init?.method === "DELETE") {
      deletes.push(url.pathname + url.search);
      if (url.search !== "?unused=1")
        return new Response(null, { status: 400 });
      const current = unused.shift()!;
      // Another writer referenced this file after our last list read.
      if (current.id === "draft") return Response.json({}, { status: 409 });
      total--;
      publishActivity(server, "attachment_deleted", current.id);
      return Response.json({ status: "ok" });
    }
    return server.handle(input, init);
  };
  await openDesktop(handle);
  await waitFor(() => expect(server.hasEventStream("b")).toBe(true));
  fireEvent.click(screen.getByTestId("card-title"));
  const input = await screen.findByTestId("comment-input");
  expect(input).toBeVisible();
  const composer = within(input).getByRole("textbox");
  fireEvent.paste(composer, {
    clipboardData: {
      files: [new File(["note"], "draft.txt", { type: "text/plain" })],
    },
  });
  await screen.findByText("draft.txt");
  fireEvent.click(screen.getByTestId("comment-cancel"));
  expect(await screen.findByText("Unused uploads (20)")).toBeVisible();
  expect(deletes).toEqual([]);
  cleanup();
  server.closeEvents("b");
  await openDesktop(handle);
  await waitFor(() => expect(server.hasEventStream("b")).toBe(true));
  fireEvent.click(screen.getByTestId("card-title"));
  fireEvent.click(await screen.findByText("Unused uploads (20)"));
  expect(screen.getByTestId("card-attachments-upload")).toBeDisabled();
  // Only the file detached from a description can be restored to it.
  expect(screen.getAllByTestId("card-attachment-restore")).toHaveLength(1);
  const confirm = async (fileName: string) => {
    fireEvent.click(
      screen.getByRole("button", { name: "Delete file " + fileName }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Delete file" }));
  };
  await confirm("draft.txt");
  await screen.findByText("The file is in use and was kept.");
  await waitFor(() => expect(screen.queryByText("draft.txt")).toBeNull());
  expect(screen.getByTestId("card-attachments-upload")).toBeDisabled();
  await confirm("old-0.txt");
  await waitFor(() =>
    expect(screen.getByTestId("card-attachments-upload")).toBeEnabled(),
  );
  expect(deletes).toEqual([
    "/api/v1/attachments/draft?unused=1",
    "/api/v1/attachments/old-0?unused=1",
  ]);
  expect(total).toBe(LIMITS.attachmentsPerCard - 1);
});

it.each([
  ["image/png", "sample.png", "![sample.png]"],
  ["text/plain", "sample.txt", "[sample.txt]"],
])(
  "pastes the inspected %s filename into the description and a comment",
  async (mimeType, fileName, label) => {
    const server = fixture();
    const uploads: string[] = [];
    let readAfterSend = false;
    let summaries = 0;
    let finishUpload!: () => void;
    const uploaded = new Promise<void>((resolve) => {
      finishUpload = resolve;
    });
    await openDesktop(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/summary")) summaries++;
      if (
        url.pathname === "/api/v1/cards/task/attachments" &&
        url.search === "?detached=1" &&
        server.commentsByCard.get("task")?.length
      )
        readAfterSend = true;
      if (
        url.pathname === "/api/v1/cards/task/attachments" &&
        init?.method === "POST"
      ) {
        uploads.push(url.search);
        publishActivity(server, "attachment_updated", "file-" + uploads.length);
        if (url.search === "?inline=1") await uploaded;
        return Response.json(
          {
            id: "file-" + uploads.length,
            mimeType,
            fileName,
          },
          { status: 201 },
        );
      }
      const response = await server.handle(input, init);
      if (response.ok && url.pathname === comments && init?.method === "POST") {
        const saved = server.commentsByCard.get("task")![0];
        publishActivity(server, "comment_added", saved.id);
      }
      return response;
    });
    await waitFor(() => expect(server.hasEventStream("b")).toBe(true));
    fireEvent.click(screen.getByTestId("card-title"));
    const dialog = within(await desktopPanel());
    const file = new File(["sample"], "sample.cmd", { type: mimeType });
    const section = dialog
      .getByTestId("card-description-toggle")
      .closest("section")!;
    const description = await within(section).findByTestId("mock-mdx-input");
    await act(async () => {
      fireEvent.paste(description, { clipboardData: { files: [file] } });
    });
    fireEvent.blur(description);
    await waitFor(() =>
      expect(server.boards.get("b")!.cards.task.description).toContain(
        label + "(/api/v1/attachments/file-1/content)",
      ),
    );
    const composer = within(
      await dialog.findByTestId("comment-input"),
    ).getByRole("textbox");
    const before = summaries;
    fireEvent.paste(composer, { clipboardData: { files: [file] } });
    try {
      // The upload can commit and refresh the board before its HTTP response.
      await waitFor(() => expect(summaries).toBeGreaterThan(before));
      expect(composer).toBeInTheDocument();
    } finally {
      finishUpload();
    }
    await waitFor(() =>
      expect(composer).toHaveValue(
        label + "(/api/v1/attachments/file-2/content)",
      ),
    );
    expect(uploads).toEqual(["?description=1", "?inline=1"]);
    fireEvent.click(dialog.getByTestId("comment-send"));
    await waitFor(() => expect(readAfterSend).toBe(true));
  },
);

it("retries the same mention after a lost response and reads the saved edit and deletion", async () => {
  const server = fixture();
  const commands: string[] = [];
  let saved: CommentDto | undefined;
  let summaries = 0;
  await openDesktop(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/summary")) summaries++;
    // The panel uses the card-scoped route. FakeServer stores revisions by comment.
    if (saved && pathname === comments + "/" + saved.id + "/revisions") {
      const url = new URL(String(input));
      url.pathname = "/api/v1/comments/" + saved.id + "/revisions";
      return server.handle(url, init);
    }
    if (pathname === comments && init?.method === "POST") {
      commands.push(JSON.parse(String(init.body)).commandId);
      if (saved) return Response.json(saved);
      saved = await (await server.handle(input, init)).json();
      server.seedActivity("task", [
        {
          source: "activity",
          type: "comment_added",
          id: "added",
          at: 1,
          actorId: "user-1",
          commentId: saved!.id,
          cardId: "task",
        },
      ]);
      throw new TypeError("Lost response");
    }
    const response = await server.handle(input, init);
    if (response.ok && init?.method === "PATCH" && saved) {
      publishActivity(server, "comment_updated", saved.id);
    }
    if (response.ok && init?.method === "DELETE") {
      server.seedActivity("task", [
        {
          source: "activity",
          type: "comment_deleted",
          id: "removed",
          at: 3,
          actorId: "user-1",
          commentId: saved!.id,
          cardId: "task",
        },
      ]);
      publishActivity(server, "comment_deleted", saved!.id, "removed");
    }
    return response;
  });
  await waitFor(() => expect(server.hasEventStream("b")).toBe(true));
  fireEvent.click(screen.getByTestId("card-title"));
  const dialog = within(await desktopPanel());
  const toggle = await dialog.findByTestId("activity-toggle");
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  const input = within(await dialog.findByTestId("comment-input")).getByRole(
    "textbox",
  );
  input.focus();
  expect(fireEvent.keyDown(input, { key: "@" })).toBe(true);
  expect(screen.queryByTestId("mention-option-user-1")).toBeNull();
  // Pasted mentions from existing comments must survive retries and edits.
  const text = "@note " + mentionMarkdown("Owner", "user-1");
  fireEvent.change(input, { target: { value: text } });
  expect((input as HTMLInputElement).value).toContain(mentionHref("user-1"));
  fireEvent.click(dialog.getByTestId("comment-send"));
  await waitFor(() => expect(dialog.getByTestId("comment-send")).toBeEnabled());
  expect(dialog.queryByTestId("comment")).toBeNull();
  // Closing and reopening the thread must not give an unchanged draft a new key.
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  fireEvent.click(await dialog.findByTestId("comment-send"));
  await waitFor(() => {
    expect(commands).toHaveLength(2);
    expect(dialog.getAllByTestId("comment")).toHaveLength(1);
    expect(dialog.getByTestId("comment-send")).toBeDisabled();
  });
  expect(commands[0]).toBeTruthy();
  expect(commands[1]).toBe(commands[0]);
  expect(saved?.text).toBe(text);
  // The original commit's delayed frame arrives after the idempotent retry.
  act(() => publishActivity(server, "comment_added", saved!.id, "added"));
  await waitFor(() => expect(summaries).toBeGreaterThan(1));
  server.seedRevisions(saved!.id, [
    {
      id: "revision-1",
      revisionNumber: 1,
      createdAt: 2,
      editorId: "user-1",
      editorName: "Owner",
      actorType: "human",
      agentName: null,
      cause: "author_edit",
      beforeText: saved!.text,
      afterText: "New text",
    },
  ]);
  fireEvent.click(dialog.getByTestId("comment-edit"));
  const edit = within(dialog.getByTestId("comment"));
  fireEvent.change(await edit.findByRole("textbox"), {
    target: { value: "New text" },
  });
  fireEvent.click(edit.getByTestId("comment-edit-save"));
  fireEvent.click(await dialog.findByTestId("comment-edited"));
  const historyPanel = await screen.findByRole("complementary", {
    name: "Edit history",
  });
  expect(historyPanel).toHaveAttribute("data-workspace-panel");
  const history = within(historyPanel);
  expect(
    await history.findByTestId("comment-history-revision"),
  ).toHaveTextContent("New text");
  fireEvent.click(history.getByRole("button", { name: "Back" }));
  const returned = within(await desktopPanel());
  fireEvent.click(await returned.findByTestId("comment-delete"));
  const confirmation = within(
    await returned.findByRole("group", { name: /Delete .* comment/u }),
  );
  fireEvent.click(confirmation.getByRole("button", { name: "Delete" }));
  await waitFor(() =>
    expect(server.commentsByCard.get("task")).toHaveLength(0),
  );
  fireEvent.click(returned.getByTestId("activity-tab-history"));
  expect(await returned.findByText("Deleted a comment")).toBeVisible();
  expect(returned.queryByText("New text")).toBeNull();
  expect(server.requests.some(({ path }) => path.endsWith("/members"))).toBe(
    false,
  );
});

function agentComment(text: string): CommentDto {
  return {
    id: "pending-a1",
    cardId: "task",
    authorId: "user-1",
    text,
    kind: "note",
    actorType: "agent",
    apiTokenId: "pat",
    agentName: "Quality",
    agentSessionId: null,
    createdAt: 1,
  };
}

it.each(["delayed", "lost"])(
  "shows a committed comment once while its POST response is %s",
  async (response) => {
    const server = fixture();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let saved: CommentDto | undefined;
    await openDesktop(async (input, init) => {
      if (
        new URL(String(input)).pathname !== comments ||
        init?.method !== "POST"
      )
        return server.handle(input, init);
      const { commandId } = JSON.parse(String(init.body));
      if (saved) return Response.json(saved);
      const created: CommentDto = await (
        await server.handle(input, init)
      ).json();
      // Desktop persists the command id as the comment id.
      saved = { ...created, id: commandId };
      server.seedComments("task", [saved]);
      publishActivity(server, "comment_added", saved.id);
      await held;
      if (response === "lost") throw new TypeError("Lost response");
      return Response.json(saved, { status: 201 });
    });
    await waitFor(() => expect(server.hasEventStream("b")).toBe(true));
    fireEvent.click(screen.getByTestId("card-title"));
    const input = within(await screen.findByTestId("comment-input")).getByRole(
      "textbox",
    );
    fireEvent.change(input, { target: { value: "Only once" } });
    fireEvent.click(screen.getByTestId("comment-send"));
    try {
      await screen.findByTestId("comment-edit");
      expect(screen.getAllByTestId("comment")).toHaveLength(1);
      expect(screen.getByTestId("comment")).toHaveAttribute(
        "data-comment-id",
        saved!.id,
      );
      expect(screen.getByTestId("comment")).not.toHaveAttribute("data-pending");
    } finally {
      release();
    }
    if (response === "lost") {
      await waitFor(() =>
        expect(screen.getByTestId("comment-send")).toBeEnabled(),
      );
      expect(screen.getByTestId("comment")).toHaveTextContent("Only once");
      fireEvent.click(screen.getByTestId("comment-send"));
      expect(screen.getAllByTestId("comment")).toHaveLength(1);
    }
    await waitFor(() =>
      expect(
        within(screen.getByTestId("comment-input")).getByRole("textbox"),
      ).toHaveValue(""),
    );
    expect(screen.getByTestId("comment")).toHaveTextContent("Only once");
  },
);

it.each(["activity", "reconnect"])(
  "refreshes the selected filter once after %s during its first read",
  async (signal) => {
    const server = fixture();
    let reads = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await openDesktop(async (input, init) => {
      const url = new URL(String(input));
      const response = await server.handle(input, init);
      if (
        url.pathname === comments &&
        url.searchParams.get("kind") === "blocker"
      ) {
        if (++reads === 1) await held;
      }
      return response;
    });
    await waitFor(() => expect(server.hasEventStream("b")).toBe(true));
    fireEvent.click(screen.getByTestId("card-title"));
    const filter = await screen.findByTestId("comment-filter-blocker");
    fireEvent.click(filter);
    await waitFor(() => expect(reads).toBe(1));
    const added = { ...agentComment("New blocker"), kind: "blocker" as const };
    server.seedComments("task", [added]);
    if (signal === "activity") {
      await act(async () => {
        publishActivity(server, "comment_added", added.id);
        publishActivity(server, "comment_updated", added.id);
      });
    } else {
      act(() => server.closeEvents("b"));
      await waitFor(() => expect(server.hasEventStream("b")).toBe(true), {
        timeout: 4_000,
      });
    }
    expect(reads).toBe(1);
    release();
    expect(await screen.findByTestId("comment")).toHaveTextContent(added.text);
    expect(filter).toHaveAttribute("aria-pressed", "true");
    expect(reads).toBe(2);
  },
);

it("refreshes remote edits and deletions in both tabs without overwriting a draft with an older response", async () => {
  const server = fixture();
  const seed = (text?: string) => {
    server.seedComments("task", text ? [agentComment(text)] : []);
    server.seedActivity("task", [
      {
        source: "activity",
        id: text ? "edit" : "gone",
        at: 2,
        actorId: "user-1",
        actorType: "agent",
        cardId: "task",
        commentId: "pending-a1",
        type: text ? "comment_updated" : "comment_deleted",
        changes: text
          ? [{ field: "comment", from: null, to: text }]
          : undefined,
      },
    ]);
  };
  seed("Old content");
  let hold = false;
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held: Promise<Response>[] = [];
  await openDesktop((input, init) => {
    const { pathname } = new URL(String(input));
    const response = server.handle(input, init);
    if (!hold || (pathname !== comments && !pathname.endsWith("/activity")))
      return response;
    const pending = response.then(async (page) => {
      await delayed;
      return page;
    });
    held.push(pending);
    return pending;
  });
  fireEvent.click(screen.getByTestId("card-title"));
  const input = within(await screen.findByTestId("comment-input")).getByRole(
    "textbox",
  );
  fireEvent.change(input, { target: { value: "Local draft" } });
  expect(await screen.findByTestId("history-entry")).toHaveTextContent(
    "Old content",
  );
  act(() => {
    hold = true;
    window.dispatchEvent(new Event("focus"));
    hold = false;
  });
  try {
    seed("Revised content");
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("comment")).toHaveTextContent(
        "Revised content",
      );
      expect(screen.getByTestId("history-entry")).toHaveTextContent(
        "Revised content",
      );
    });
    seed();
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(screen.queryByTestId("comment")).toBeNull());
    await screen.findByText("Deleted a comment");
    expect(held).toHaveLength(2);
  } finally {
    await act(async () => {
      release();
      await Promise.all(held);
    });
  }
  expect(screen.queryByTestId("comment")).toBeNull();
  expect(screen.getByTestId("history-entry")).toHaveTextContent(
    "Deleted a comment",
  );
  expect(input).toHaveValue("Local draft");
  expect(screen.getByTestId("comment-send")).toBeEnabled();
});

function mentionFor(comment: CommentDto): AttentionNotificationDto {
  return {
    id: "notice",
    boardId: "b",
    cardId: "task",
    cardIssueKey: "JD-020",
    cardState: "live",
    boardArchived: false,
    type: "comment.mention",
    category: "mention",
    title: "Check task",
    body: null,
    data: { commentId: comment.id },
    createdAt: 1,
    readAt: null,
  };
}

function inboxPage(item: AttentionNotificationDto) {
  const all = Number(item.readAt === null);
  const counts = { all, mentions: all, approvals: 0, system: 0 };
  return Response.json({
    counts,
    items: [item],
    nextCursor: null,
    unreadCount: all,
  });
}

it.each(["refresh", "older page"])(
  "keeps following a mention when focus interrupts paging and %s resolves first",
  async (first) => {
    const server = fixture();
    const user = userEvent.setup();
    const target = agentComment("Mention on page two");
    const item = mentionFor(target);
    const cursors: string[] = [];
    let releaseRefresh!: () => void;
    const refreshing = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refreshed = false;
    let refreshStarted = false;
    await openDesktop(async (input, init) => {
      const { pathname, searchParams } = new URL(String(input));
      if (pathname === inbox) return inboxPage(item);
      if (pathname === inbox + "/notice/read") {
        item.readAt = 10;
        return Response.json(item);
      }
      if (pathname !== comments) return server.handle(input, init);
      const cursor = searchParams.get("cursor");
      if (cursor) {
        cursors.push(cursor);
        if (cursors.length === 1) {
          await delayed;
          return Response.json({
            items: [agentComment("Outdated text")],
            nextCursor: null,
          });
        }
        return Response.json({ items: [target], nextCursor: null });
      }
      if (refreshed) {
        refreshStarted = true;
        if (first === "older page") await refreshing;
      }
      const newer = agentComment(refreshed ? "Refreshed page one" : "Page one");
      return Response.json({
        items: [
          {
            ...newer,
            id: refreshed ? "fresh" : "newer",
            createdAt: refreshed ? 3 : 2,
          },
        ],
        nextCursor: refreshed ? "3:fresh" : "2:newer",
      });
    });
    await user.click(await screen.findByTestId("notifications-bell"));
    await user.click(await screen.findByTestId("inbox-row-link"));
    try {
      await waitFor(() => expect(cursors).toEqual(["2:newer"]));
      refreshed = true;
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      if (first === "older page") {
        await waitFor(() => expect(refreshStarted).toBe(true));
        await act(async () => {
          release();
          await delayed;
        });
        expect(cursors).toEqual(["2:newer"]);
      } else {
        await screen.findByText("Refreshed page one");
      }
    } finally {
      release();
      releaseRefresh();
    }
    const row = (await screen.findByText(target.text)).closest("li");
    await waitFor(() =>
      expect(row).toHaveAttribute("data-search-highlight", "true"),
    );
    expect(cursors).toEqual(["2:newer", "3:fresh"]);
    expect(screen.queryByText("Outdated text")).toBeNull();
  },
);

it("counts, reads, reopens and follows a local mention to the exact card comment", async () => {
  const server = fixture();
  const invitations = vi.spyOn(api, "listInvitations");
  const user = userEvent.setup();
  const comment = agentComment("Question");
  server.seedComments("task", [comment]);
  const item = mentionFor(comment);
  const writes: string[] = [];
  let release!: () => void;
  const delayedRead = new Promise<void>((resolve) => {
    release = resolve;
  });
  await openDesktop(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (!pathname.startsWith(inbox)) return server.handle(input, init);
    if (init?.method === "POST") {
      writes.push(pathname.slice(inbox.length));
      if (writes.length === 5) await delayedRead;
      item.readAt = pathname.endsWith("/unread") ? null : 10;
      if (!pathname.endsWith("/read-all")) return Response.json(item);
    }
    return inboxPage(item);
  });
  expect(await screen.findByTestId("notifications-badge")).toHaveTextContent(
    "1",
  );
  await user.click(screen.getByTestId("notifications-bell"));
  await screen.findByTestId("inbox-row-link");
  expect(screen.queryByTestId("inbox-tab-invitations")).toBeNull();
  expect(screen.queryByTestId("inbox-page-settings")).toBeNull();
  async function mark(unread: boolean) {
    // The badge receives the read-all counts before the row is reloaded.
    await waitFor(() => {
      expect(screen.getByTestId("inbox-row")).toHaveAttribute(
        "data-unread",
        String(!unread),
      );
      expect(screen.getByTestId("inbox-row-actions")).toBeEnabled();
    });
    await user.click(screen.getByTestId("inbox-row-actions"));
    await user.click(
      await screen.findByTestId(
        unread ? "inbox-row-mark-unread" : "inbox-row-mark-read",
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("inbox-row")).toHaveAttribute(
        "data-unread",
        String(unread),
      ),
    );
  }
  await mark(false);
  await mark(true);
  await waitFor(() =>
    expect(screen.getByTestId("inbox-page-mark-all")).toBeEnabled(),
  );
  await user.click(screen.getByTestId("inbox-page-mark-all"));
  await waitFor(() =>
    expect(screen.queryByTestId("notifications-badge")).toBeNull(),
  );
  await mark(true);
  await user.click(screen.getByTestId("inbox-row-link"));
  try {
    expect(
      await within(await desktopPanel()).findByLabelText("Title"),
    ).toHaveValue("Local task");
  } finally {
    release();
  }
  expect(await screen.findByTestId("comment")).toHaveAttribute(
    "data-search-highlight",
    "true",
  );
  expect(screen.getByTestId("comment-agent-badge")).toBeVisible();
  expect(screen.getByTestId("comment")).not.toHaveAttribute("data-pending");
  expect(
    await screen.findByTestId("activity-tab-comments-count"),
  ).toHaveTextContent("1");
  expect(screen.getByTestId("comment-edit")).toBeInTheDocument();
  expect(screen.getByTestId("comment-delete")).toBeInTheDocument();
  expect(writes).toEqual([
    "/notice/read",
    "/notice/unread",
    "/read-all",
    "/notice/unread",
    "/notice/read",
  ]);
  expect(invitations).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(screen.queryByTestId("notifications-badge")).toBeNull(),
  );
});
