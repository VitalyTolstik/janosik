import { failureRequestId } from "@/utils/failure-diagnostics";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Eye } from "lucide-react";
import type { AdminEmailTemplateDto } from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/components/Toast";
import { adminApi } from "./admin-client";
import { useAdminAuth } from "./AdminAuthContext";
import { useAdminT } from "./admin-i18n";
import { AnnouncementEditorDialog } from "./announcements/AnnouncementEditorDialog";
import { SettingsSkeleton } from "./skeletons";
import {
  Badge,
  CharCount,
  ConfirmDialog,
  ErrorState,
  Field,
  PageHeader,
  Panel,
} from "./ui";
import { fieldError } from "./validation";

/** Length caps mirroring the backend DTOs (AdminSendEmailDto / templates). */
const SUBJECT_MAX = 200;
const BODY_HTML_MAX = 20000;

/**
 * Sample values used to render a template preview (TASK-62): the placeholders
 * an operator can use, filled with plausible content so the letter reads like
 * a real one. Unknown placeholders are left intact.
 */
const PREVIEW_SAMPLES: Record<string, string> = {
  code: "482913",
  minutes: "10",
  email: "you@example.com",
  board: "Product board",
  count: "7",
  hours: "24",
  tasks:
    "<li><strong>Fix the mobile layout</strong> (Product board) — due 2026-11-01</li><li><strong>Add a label filter</strong> (Product board) — due 2026-11-02</li>",
};

/** Fill `{{name}}` placeholders with the preview samples. */
function renderPreview(template: string): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(PREVIEW_SAMPLES, name)
      ? PREVIEW_SAMPLES[name]
      : match,
  );
}

/**
 * Communications (TASK-62): compose a broadcast (in-app banner, optional
 * email) to everyone or hand-picked users, send a one-off letter, edit the
 * mail templates. The full announcement history is its own entity page
 * (`/admin/announcements`) — this page just points there.
 */
export function CommsPage() {
  const t = useAdminT();
  const toast = useToast();
  // TASK-79: comms writes (announcements, one-off mail, templates) are
  // owner-only server-side; an operator sees the letters but edits nothing.
  const { admin } = useAdminAuth();
  const isOwner = admin?.role === "OWNER";
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [loadRequestId, setLoadRequestId] = useState<string>();
  const [templates, setTemplates] = useState<AdminEmailTemplateDto[]>([]);

  const [creating, setCreating] = useState(false);

  const [mailTo, setMailTo] = useState("");
  const [mailSubject, setMailSubject] = useState("");
  const [mailBody, setMailBody] = useState("");
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState<
    Record<string, { subject: string; bodyHtml: string }>
  >({});
  const [preview, setPreview] = useState<{
    label: string;
    subject: string;
    html: string;
  } | null>(null);
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const previewCloseRef = useRef<HTMLButtonElement | null>(null);
  const previewFrameRef = useRef<HTMLIFrameElement | null>(null);
  // QA-A6: resetting a template throws away authored content, so it confirms
  // first (and stays single-flight while the DELETE is in flight).
  const [resetKey, setResetKey] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);

  const toError = fieldError(t, mailTo, { required: true, email: true });

  const load = useCallback(() => {
    adminApi
      .listEmailTemplates()
      .then((nextTemplates) => {
        setTemplates(nextTemplates);
        setDraft(
          Object.fromEntries(
            nextTemplates.map((entry) => [
              entry.key,
              { subject: entry.subject, bodyHtml: entry.bodyHtml },
            ]),
          ),
        );
        setPhase("ready");
      })
      .catch((error: unknown) => {
        setLoadRequestId(failureRequestId(error));
        setPhase("error");
      });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (preview === null) return;
    let refocus: number | undefined;
    const handleBlur = () => {
      window.clearTimeout(refocus);
      // The sandboxed document receives its own key events after a click.
      // Wait until the browser has moved focus into it before taking focus
      // back, leaving the pointer interaction and scrolling inside the frame.
      refocus = window.setTimeout(() => {
        const frame = previewFrameRef.current;
        if (frame && document.activeElement === frame)
          previewCloseRef.current?.focus({ preventScroll: true });
      }, 0);
    };
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("blur", handleBlur);
      window.clearTimeout(refocus);
    };
  }, [preview]);

  const send = useCallback(async () => {
    setSending(true);
    try {
      const result = await adminApi.sendEmail({
        to: mailTo,
        subject: mailSubject,
        body: mailBody,
      });
      if (result.ok) {
        toast.success(t("admin.comms.sent"));
        setMailTo("");
        setMailSubject("");
        setMailBody("");
      } else {
        toast.error(result.error ?? t("admin.common.actionFailed"));
      }
    } catch {
      toast.error(t("admin.common.actionFailed"));
    } finally {
      setSending(false);
    }
  }, [mailTo, mailSubject, mailBody, t, toast]);

  // Keep the roster row and its editable draft in step after save/reset.
  const applyTemplate = useCallback((updated: AdminEmailTemplateDto) => {
    setTemplates((current) =>
      current.map((row) => (row.key === updated.key ? updated : row)),
    );
    setDraft((current) => ({
      ...current,
      [updated.key]: { subject: updated.subject, bodyHtml: updated.bodyHtml },
    }));
  }, []);

  const saveTemplate = useCallback(
    async (key: string) => {
      const entry = draft[key];
      if (!entry) return;
      try {
        const updated = await adminApi.updateEmailTemplate(key, entry);
        applyTemplate(updated);
        toast.success(t("admin.comms.saved"));
      } catch {
        toast.error(t("admin.common.actionFailed"));
      }
    },
    [applyTemplate, draft, t, toast],
  );

  const resetTemplate = useCallback(
    async (key: string) => {
      if (resetting) return;
      setResetting(true);
      try {
        const updated = await adminApi.resetEmailTemplate(key);
        applyTemplate(updated);
        toast.success(t("admin.comms.templates.resetDone"));
        setResetKey(null);
      } catch {
        toast.error(t("admin.common.actionFailed"));
      } finally {
        setResetting(false);
      }
    },
    [resetting, t, toast, applyTemplate, setResetKey],
  );

  if (phase === "loading")
    return <SettingsSkeleton testId="admin-comms-skeleton" panels={3} wide />;
  if (phase === "error") {
    return (
      <ErrorState
        requestId={loadRequestId}
        onRetry={() => {
          setPhase("loading");
          load();
        }}
      />
    );
  }

  return (
    <div className="w-full max-w-4xl space-y-4 p-4">
      <PageHeader
        title={t("admin.comms.title")}
        subtitle={t("admin.comms.subtitle")}
      />

      <Panel className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-ui-heading font-medium">
            {t("admin.comms.announcements")}
          </h2>
          <p className="text-ui-label text-muted-foreground">
            {t("admin.comms.announcements.hint")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            asChild
            className="max-lg:min-h-11"
          >
            <Link to="/admin/announcements">
              {t("admin.announcements.title")}
            </Link>
          </Button>
          <Button
            size="sm"
            disabled={!isOwner}
            data-testid="admin-announcement-new"
            className="max-lg:min-h-11"
            onClick={() => setCreating(true)}
          >
            {t("admin.comms.new")}
          </Button>
        </div>
      </Panel>

      <Panel className="p-4">
        <h2 className="mb-3 text-ui-heading font-medium">
          {t("admin.comms.email.title")}
        </h2>
        <div className="grid gap-3">
          <label className="flex flex-col gap-1 text-ui-label">
            <span className="text-muted-foreground">
              {t("admin.comms.email.to")}
            </span>
            <Input
              type="email"
              value={mailTo}
              invalid={mailTo.trim() !== "" && toError !== null}
              data-testid="admin-email-to"
              disabled={!isOwner}
              onChange={(event) => setMailTo(event.target.value)}
            />
            {mailTo.trim() !== "" && toError !== null ? (
              <span
                role="alert"
                className="text-ui-meta text-(--agent-tone-danger)"
              >
                {toError}
              </span>
            ) : null}
          </label>
          <label className="flex flex-col gap-1 text-ui-label">
            <span className="text-muted-foreground">
              {t("admin.comms.email.subject")}
            </span>
            <Input
              value={mailSubject}
              maxLength={SUBJECT_MAX}
              data-testid="admin-email-subject"
              disabled={!isOwner}
              onChange={(event) => setMailSubject(event.target.value)}
            />
            <CharCount value={mailSubject} max={SUBJECT_MAX} />
          </label>
          <label className="flex flex-col gap-1 text-ui-label">
            <span className="text-muted-foreground">
              {t("admin.comms.email.body")}
            </span>
            <Textarea
              value={mailBody}
              maxLength={BODY_HTML_MAX}
              data-testid="admin-email-body"
              disabled={!isOwner}
              onChange={(event) => setMailBody(event.target.value)}
            />
            <CharCount value={mailBody} max={BODY_HTML_MAX} />
          </label>
        </div>
        <div className="mt-3 flex justify-end">
          <Button
            size="sm"
            disabled={
              !isOwner ||
              sending ||
              mailTo.trim() === "" ||
              toError !== null ||
              mailSubject.trim() === "" ||
              mailBody.trim() === ""
            }
            data-testid="admin-email-send"
            className="max-lg:min-h-11"
            onClick={() => void send()}
          >
            {t("admin.comms.email.send")}
          </Button>
        </div>
      </Panel>

      <Panel className="p-4">
        <h2 className="mb-3 text-ui-heading font-medium">
          {t("admin.comms.templates.title")}
        </h2>
        <div className="space-y-4">
          {templates.map((template) => (
            <div key={template.key} className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-ui-body font-medium">{template.label}</p>
                {template.custom ? (
                  <Badge variant="primary">{t("admin.comms.custom")}</Badge>
                ) : (
                  <Badge variant="neutral">{t("admin.comms.default")}</Badge>
                )}
                {template.placeholders.length > 0 ? (
                  <span className="text-ui-meta text-muted-foreground">
                    {t("admin.comms.templates.placeholders", {
                      list: template.placeholders
                        .map((name) => `{{${name}}}`)
                        .join(", "),
                    })}
                  </span>
                ) : null}
              </div>
              <Field
                htmlFor={`admin-template-subject-${template.key}`}
                label={t("admin.comms.templates.subject")}
              >
                <Input
                  id={`admin-template-subject-${template.key}`}
                  data-testid={`admin-template-subject-${template.key}`}
                  aria-label={t("admin.comms.templates.subject")}
                  value={draft[template.key]?.subject ?? ""}
                  maxLength={SUBJECT_MAX}
                  placeholder={t("admin.comms.templates.subject")}
                  disabled={!isOwner}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      [template.key]: {
                        subject: event.target.value,
                        bodyHtml: current[template.key]?.bodyHtml ?? "",
                      },
                    }))
                  }
                />
              </Field>
              <CharCount
                value={draft[template.key]?.subject ?? ""}
                max={SUBJECT_MAX}
              />
              <Textarea
                id={`admin-template-body-${template.key}`}
                data-testid={`admin-template-body-${template.key}`}
                aria-label={t("admin.comms.templates.body")}
                value={draft[template.key]?.bodyHtml ?? ""}
                maxLength={BODY_HTML_MAX}
                placeholder={t("admin.comms.templates.body")}
                disabled={!isOwner}
                onChange={(event) =>
                  setDraft((current) => ({
                    ...current,
                    [template.key]: {
                      subject: current[template.key]?.subject ?? "",
                      bodyHtml: event.target.value,
                    },
                  }))
                }
              />
              <div className="flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid={`admin-template-preview-${template.key}`}
                  onClick={(event) => {
                    previewTriggerRef.current = event.currentTarget;
                    setPreview({
                      label: template.label,
                      subject: renderPreview(
                        draft[template.key]?.subject ?? "",
                      ),
                      html: renderPreview(draft[template.key]?.bodyHtml ?? ""),
                    });
                  }}
                >
                  <Eye className="h-3.5 w-3.5" aria-hidden />
                  {t("admin.comms.templates.preview")}
                </Button>
                {template.custom ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid={`admin-template-reset-${template.key}`}
                    disabled={!isOwner}
                    onClick={() => setResetKey(template.key)}
                  >
                    {t("admin.comms.templates.reset")}
                  </Button>
                ) : null}
                <Button
                  variant="outline"
                  size="sm"
                  data-testid={`admin-template-save-${template.key}`}
                  disabled={!isOwner}
                  className="max-lg:min-h-11"
                  onClick={() => void saveTemplate(template.key)}
                >
                  {t("admin.common.save")}
                </Button>
              </div>
            </div>
          ))}
        </div>
      </Panel>

      <Dialog
        open={preview !== null}
        onOpenChange={(next) => (next ? undefined : setPreview(null))}
      >
        <DialogContent
          className="max-w-2xl"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            previewCloseRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            const trigger = previewTriggerRef.current;
            if (!trigger?.isConnected) return;
            event.preventDefault();
            trigger.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle className="leading-snug">
              {t("admin.comms.templates.previewTitle")}
              {preview ? ` — ${preview.label}` : ""}
            </DialogTitle>
          </DialogHeader>
          {preview ? (
            <div className="space-y-3">
              <div className="rounded-lg border border-border bg-hover/40 px-3 py-2">
                <p className="text-ui-micro uppercase tracking-wide text-muted-foreground">
                  {t("admin.comms.templates.subject")}
                </p>
                <p className="text-ui-body text-foreground">
                  {preview.subject}
                </p>
              </div>
              <iframe
                ref={previewFrameRef}
                title={t("admin.comms.templates.previewTitle")}
                srcDoc={preview.html}
                sandbox=""
                tabIndex={-1}
                data-testid="admin-template-preview-frame"
                className="h-[60vh] w-full rounded-lg border border-border bg-white"
              />
              <p className="text-ui-meta text-muted-foreground">
                {t("admin.comms.templates.previewNote")}
              </p>
            </div>
          ) : null}
          <DialogFooter>
            <Button
              size="sm"
              variant="outline"
              ref={previewCloseRef}
              data-testid="admin-template-preview-close"
              onClick={() => setPreview(null)}
            >
              {t("admin.common.close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={resetKey !== null}
        title={t("admin.comms.templates.resetConfirm.title", {
          name:
            templates.find((template) => template.key === resetKey)?.label ??
            resetKey ??
            "",
        })}
        body={t("admin.comms.templates.resetConfirm.body")}
        confirmLabel={t("admin.comms.templates.reset")}
        busy={resetting}
        onConfirm={() => {
          if (resetKey !== null) void resetTemplate(resetKey);
        }}
        onClose={() => {
          if (!resetting) setResetKey(null);
        }}
      />

      {creating ? (
        <AnnouncementEditorDialog
          onClose={() => setCreating(false)}
          onDone={load}
        />
      ) : null}
    </div>
  );
}
