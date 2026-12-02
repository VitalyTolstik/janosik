import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AttachmentDto } from "@janosik/shared";

import { api, ApiError } from "@/api/client";
import { AttachmentPanel } from "@/components/board/AttachmentPanel";
import { ToastProvider } from "@/components/Toast";
import { I18nProvider } from "@/i18n";

vi.mock("@/components/workspace/WorkspacePanel", () => ({
  WorkspacePanel: ({
    children,
    title,
  }: {
    children: ReactNode;
    title: string;
  }) => <section aria-label={title}>{children}</section>,
}));

function renderPanel() {
  return render(
    <I18nProvider>
      <ToastProvider>
        <AttachmentPanel
          cardId="card-1"
          attachmentId="att-1"
          issueKey="JAN-1"
        />
      </ToastProvider>
    </I18nProvider>,
  );
}

describe("AttachmentPanel error states", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
    vi.spyOn(api, "listAttachments");
    vi.spyOn(api, "listDetachedAttachments");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    [403, "forbidden", "You do not have access to this attachment"],
    [
      404,
      "deleted",
      "This attachment was deleted or is no longer on this card",
    ],
  ])(
    "renders a %s attachment as %s, not missing",
    async (status, state, text) => {
      const error = new ApiError(status as number, null);
      vi.mocked(api.listAttachments).mockRejectedValue(error);
      vi.mocked(api.listDetachedAttachments).mockRejectedValue(error);

      renderPanel();

      expect(await screen.findByTestId(`attachment-${state}`)).toHaveAttribute(
        "data-status",
        state,
      );
      expect(screen.getByText(text)).toBeVisible();
      expect(screen.queryByTestId("attachment-missing")).toBeNull();
    },
  );

  it("labels a non-image preview by its real type, not as an image", async () => {
    const textFile: AttachmentDto = {
      id: "att-1",
      cardId: "card-1",
      fileName: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 12,
      uploadedById: "user-1",
      transcodeStatus: "none",
      hasThumbnail: false,
      hasPoster: false,
      createdAt: Date.UTC(2026, 8, 20, 10, 0),
    };
    vi.mocked(api.listAttachments).mockResolvedValue([textFile]);
    vi.mocked(api.listDetachedAttachments).mockResolvedValue([]);

    renderPanel();

    expect(await screen.findByText("Text")).toBeVisible();
    expect(screen.queryByText("Image preview")).toBeNull();
  });

  it("renders a network failure as a retryable load error", async () => {
    vi.mocked(api.listAttachments).mockRejectedValue(new Error("offline"));
    vi.mocked(api.listDetachedAttachments).mockRejectedValue(
      new Error("offline"),
    );

    renderPanel();

    expect(await screen.findByTestId("attachment-error")).toHaveAttribute(
      "data-status",
      "error",
    );
    expect(screen.getByText("Could not load this attachment")).toBeVisible();
  });
});
