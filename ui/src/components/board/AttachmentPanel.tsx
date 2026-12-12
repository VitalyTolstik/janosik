import { SupportCode } from "@/components/errors/SupportDiagnostics";
import { failureRequestId } from "@/utils/failure-diagnostics";
import { createElement, useEffect, useRef, useState } from "react";
import { Download, FileImage, Loader2 } from "lucide-react";
import type { AttachmentDto } from "@janosik/shared";

import { api, ApiError, isApiEnabled } from "@/api/client";
import { mimeIcon, mimeLabelKey } from "@/components/board/CardAttachments";
import { RecoveryNotice } from "@/components/errors/RecoveryNotice";
import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { formatDate, useHour12, useI18n } from "@/i18n";
import { downloadBlob } from "@/utils/download";

interface AttachmentPanelProps {
  cardId: string;
  attachmentId: string;
  issueKey?: string;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * RP-03: one attachment in the shared right panel. Image formats render
 * inline; other formats keep the ordinary download action. The panel's Back
 * button returns to the card (the card stays mounted on the board behind it).
 */
export function AttachmentPanel({
  cardId,
  attachmentId,
  issueKey,
}: AttachmentPanelProps) {
  const { t, lang } = useI18n();
  const hour12 = useHour12();
  const toast = useToast();
  const [attachment, setAttachment] = useState<AttachmentDto | null>(null);
  const [status, setStatus] = useState<
    "loading" | "ready" | "missing" | "forbidden" | "deleted" | "error"
  >("loading");
  const [url, setUrl] = useState<string | null>(null);
  const [loadRequestId, setLoadRequestId] = useState<string>();
  const [imageFailure, setImageFailure] = useState<{ requestId?: string }>();
  const [attempt, setAttempt] = useState(0);
  const [imageAttempt, setImageAttempt] = useState(0);
  const [downloading, setDownloading] = useState(false);
  // The preview can be taller than a phone screen; start on the scrollport so
  // PageDown/arrow keys work without tabbing through the header first.
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      if (!isApiEnabled()) {
        setStatus("missing");
        return;
      }
      try {
        const [items, detached] = await Promise.all([
          api.listAttachments(cardId),
          api.listDetachedAttachments(cardId),
        ]);
        if (!alive) return;
        const found =
          [...items, ...detached].find((item) => item.id === attachmentId) ??
          null;
        setAttachment(found);
        setStatus(found ? "ready" : "missing");
      } catch (error) {
        if (!alive) return;
        setLoadRequestId(failureRequestId(error));
        // A 403 is not a deleted file, and a dropped connection is neither.
        setStatus(
          error instanceof ApiError
            ? error.status === 403
              ? "forbidden"
              : error.status === 404 || error.status === 410
                ? "deleted"
                : "error"
            : "error",
        );
      }
    };
    void load();
    return () => {
      alive = false;
    };
  }, [attachmentId, cardId, attempt]);

  useEffect(() => {
    if (attachment === null || !attachment.mimeType.startsWith("image/"))
      return;
    let alive = true;
    let created: string | null = null;
    api
      .fetchAttachment(attachment.id)
      .then((blob) => {
        if (!alive) return;
        created = URL.createObjectURL(blob);
        setUrl(created);
      })
      .catch((cause: unknown) => {
        if (alive) setImageFailure({ requestId: failureRequestId(cause) });
      });
    return () => {
      alive = false;
      if (created !== null) URL.revokeObjectURL(created);
    };
  }, [attachment, imageAttempt]);

  const download = async () => {
    if (attachment === null || downloading) return;
    setDownloading(true);
    try {
      const blob = await api.fetchAttachment(attachment.id);
      downloadBlob(attachment.fileName, blob);
    } catch (error) {
      const requestId = failureRequestId(error);
      if (requestId)
        toast.error(t("card.attachments.downloadError"), {
          supportCode: requestId,
        });
      else toast.error(t("card.attachments.downloadError"));
    } finally {
      setDownloading(false);
    }
  };

  const image = attachment !== null && attachment.mimeType.startsWith("image/");
  const kindLabel = !image
    ? attachment
      ? t(mimeLabelKey(attachment.mimeType))
      : t("card.attachments.previewLabel")
    : t("card.attachments.previewLabel");
  const previewIcon = attachment ? mimeIcon(attachment.mimeType) : FileImage;
  const statusMessage =
    status === "forbidden"
      ? t("card.attachments.previewForbidden")
      : status === "deleted" || status === "missing"
        ? t("card.attachments.previewDeleted")
        : t("card.attachments.previewNetwork");

  return (
    <WorkspacePanel
      id="attachment"
      title={attachment?.fileName ?? t("card.attachments.previewLabel")}
      subtitle={
        attachment
          ? [issueKey, kindLabel].filter(Boolean).join(" · ")
          : issueKey
      }
      icon={previewIcon}
      testId="attachment-panel"
      focusableScroll
      onScrollRef={scrollRef}
      initialFocusRef={scrollRef}
      flush
      footer={
        attachment ? (
          <Button
            type="button"
            variant="outline"
            className="gap-2 max-lg:min-h-11"
            data-testid="attachment-download"
            disabled={downloading}
            onClick={() => void download()}
          >
            {downloading ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <Download className="h-4 w-4" aria-hidden />
            )}
            {t("card.attachments.download")}
          </Button>
        ) : undefined
      }
    >
      {status === "loading" ? (
        <div
          className="space-y-3 p-4"
          role="status"
          data-testid="attachment-loading"
        >
          <p className="text-ui-meta text-muted-foreground">
            {t("card.attachments.loading")}
          </p>
          <Skeleton className="h-52 w-full" />
        </div>
      ) : attachment === null ? (
        <div
          className="m-4"
          data-testid={`attachment-${status}`}
          data-status={status}
        >
          <RecoveryNotice
            kind={
              status === "error"
                ? "connection"
                : status === "forbidden"
                  ? "access"
                  : "missing"
            }
            title={statusMessage}
            actions={
              status === "error" ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setStatus("loading");
                    setLoadRequestId(undefined);
                    setAttempt((value) => value + 1);
                  }}
                >
                  {t("sync.retry")}
                </Button>
              ) : undefined
            }
          >
            <SupportCode requestId={loadRequestId} />
          </RecoveryNotice>
        </div>
      ) : (
        <div className="space-y-4 p-4">
          {image ? (
            <div
              className="grid min-h-48 place-items-center overflow-hidden rounded-lg border border-border/60 bg-muted/30 p-2"
              data-testid="attachment-preview-image"
            >
              {url !== null ? (
                <img
                  src={url}
                  alt={attachment.fileName}
                  className="max-h-[60dvh] max-w-full object-contain"
                />
              ) : imageFailure ? (
                <RecoveryNotice
                  kind="connection"
                  title={t("card.attachments.downloadError")}
                  actions={
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setImageFailure(undefined);
                        setImageAttempt((value) => value + 1);
                      }}
                    >
                      {t("sync.retry")}
                    </Button>
                  }
                >
                  <SupportCode requestId={imageFailure.requestId} />
                </RecoveryNotice>
              ) : (
                <Skeleton className="h-52 w-full" />
              )}
            </div>
          ) : (
            <p className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-3 py-3 text-ui-body text-muted-foreground">
              {createElement(previewIcon, {
                className: "h-4 w-4 shrink-0",
                "aria-hidden": true,
              })}
              {kindLabel}
            </p>
          )}
          <dl className="grid grid-cols-[minmax(5rem,auto)_minmax(0,1fr)] gap-x-4 gap-y-2 text-ui-body">
            <dt className="text-muted-foreground">
              {t("card.attachments.format")}
            </dt>
            <dd className="wrap-anywhere" data-testid="attachment-mime">
              {attachment.mimeType}
            </dd>
            <dt className="text-muted-foreground">
              {t("card.attachments.card")}
            </dt>
            <dd className="wrap-anywhere" data-testid="attachment-card">
              {issueKey ?? cardId}
            </dd>
            <dt className="text-muted-foreground">
              {t("card.attachments.size")}
            </dt>
            <dd>{formatSize(attachment.sizeBytes)}</dd>
            <dt className="text-muted-foreground">
              {t("card.attachments.uploaded")}
            </dt>
            <dd>{formatDate(attachment.createdAt, lang, hour12)}</dd>
          </dl>
        </div>
      )}
    </WorkspacePanel>
  );
}
