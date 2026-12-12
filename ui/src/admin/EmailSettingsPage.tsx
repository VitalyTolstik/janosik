import { failureRequestId } from "@/utils/failure-diagnostics";
import { useCallback, useEffect, useState } from "react";
import { CircleAlert, CircleCheck, ExternalLink } from "lucide-react";
import type {
  AdminEmailSettingsDto,
  AdminEmailTestResponse,
  EmailSmtpPreset,
} from "@janosik/shared";
import { EMAIL_SMTP_PRESETS, EMAIL_SMTP_TEST_PRESETS } from "@janosik/shared";
import { formatDate, useHour12, useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/Toast";
import { ApiError } from "@/api/client";
import { adminApi } from "./admin-client";
import { useAdminT, type AdminMessageKey } from "./admin-i18n";
import { useAdminAuth } from "./AdminAuthContext";
import { CharCount, ErrorState, Field, PageHeader, Panel } from "./ui";
import { SettingsSkeleton } from "./skeletons";
import { fieldError } from "./validation";

/**
 * Email service (TASK-52) — owner-only settings page for the outgoing mail
 * transport. Pick a provider preset, enter credentials, flip the switch:
 * saving reconfigures the running backend in place, no restart and no code
 * or env change. Operators see the status read-only.
 */

type Draft = {
  provider: EmailSmtpPreset["id"];
  host: string;
  port: number;
  secure: boolean;
  from: string;
  username: string;
  password: string;
  enabled: boolean;
};

const PRESET_LABEL_KEYS: Record<EmailSmtpPreset["id"], AdminMessageKey> = {
  gmail: "admin.email.preset.gmail",
  yandex: "admin.email.preset.yandex",
  mailru: "admin.email.preset.mailru",
  brevo: "admin.email.preset.brevo",
  sendgrid: "admin.email.preset.sendgrid",
  custom: "admin.email.preset.custom",
  mailpit: "admin.email.preset.mailpit",
};

const TEST_TOAST_KEY = "admin-email-test";

const toDraft = (dto: AdminEmailSettingsDto): Draft => ({
  provider: dto.provider,
  host: dto.host,
  port: dto.port,
  secure: dto.secure,
  from: dto.source === "db" ? dto.from : "",
  username: dto.source === "db" ? dto.username : "",
  password: "",
  enabled: dto.enabled,
});

function StatusBanner({ settings }: { settings: AdminEmailSettingsDto }) {
  const t = useAdminT();
  const preset = [...EMAIL_SMTP_PRESETS, ...EMAIL_SMTP_TEST_PRESETS].find(
    (p) => p.id === settings.provider,
  );
  let text: string;
  if (settings.transportStillActive) {
    text = t("admin.email.status.transportStillActive");
  } else if (!settings.active) {
    text =
      settings.source === "none"
        ? t("admin.email.status.unconfigured")
        : t("admin.email.status.off");
  } else if (settings.source === "env") {
    text = t("admin.email.status.env");
  } else {
    text = t("admin.email.status.on", {
      provider: preset?.label ?? settings.provider,
      host: settings.host,
      port: settings.port,
    });
  }
  return (
    <div
      data-testid="admin-email-status"
      className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-ui-label ${
        settings.active
          ? "border-success/30 bg-success/10 text-foreground"
          : "border-border bg-hover/40 text-muted-foreground"
      }`}
    >
      {settings.active ? (
        <CircleCheck
          className="h-4 w-4 shrink-0 text-(--agent-tone-success)"
          aria-hidden
        />
      ) : (
        <CircleAlert className="h-4 w-4 shrink-0" aria-hidden />
      )}
      <span>{text}</span>
    </div>
  );
}

function LastProbe({ settings }: { settings: AdminEmailSettingsDto }) {
  const t = useAdminT();
  const { lang } = useI18n();
  const hour12 = useHour12();
  if (settings.lastTestAt === null) return null;
  // Older servers recorded a suppressed probe as a success.
  const disabled =
    settings.lastTestOk === null || (settings.lastTestOk && !settings.enabled);
  return (
    <p
      className="text-ui-meta text-muted-foreground"
      data-testid="admin-email-last-test"
    >
      {t("admin.email.lastTest.label")}{" "}
      {disabled ? (
        t("admin.email.status.off")
      ) : settings.lastTestOk ? (
        <span className="text-(--agent-tone-success)">
          {t("admin.email.lastTest.ok")}
        </span>
      ) : (
        <span className="text-(--agent-tone-danger)">
          {t("admin.email.lastTest.failed")}
        </span>
      )}
      {" · "}
      {formatDate(Date.parse(settings.lastTestAt), lang, hour12)}
    </p>
  );
}

export function EmailSettingsPage() {
  const t = useAdminT();
  const toast = useToast();
  const { admin } = useAdminAuth();
  const isOwner = admin?.role === "OWNER";

  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [loadRequestId, setLoadRequestId] = useState<string>();
  const [settings, setSettings] = useState<AdminEmailSettingsDto | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [testTo, setTestTo] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AdminEmailTestResponse | null>(
    null,
  );

  const load = useCallback(() => {
    adminApi
      .getEmailSettings()
      .then((dto) => {
        setSettings(dto);
        setDraft(toDraft(dto));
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

  const retry = useCallback(() => {
    setPhase("loading");
    load();
  }, [load]);

  const patch = useCallback((changes: Partial<Draft>) => {
    setDraft((current) =>
      current === null ? current : { ...current, ...changes },
    );
  }, []);

  const selectPreset = useCallback(
    (id: EmailSmtpPreset["id"]) => {
      const preset = [...EMAIL_SMTP_PRESETS, ...EMAIL_SMTP_TEST_PRESETS].find(
        (p) => p.id === id,
      );
      if (preset === undefined) return;
      patch({
        provider: id,
        host: preset.host,
        port: preset.port,
        secure: preset.secure,
        username: id === "sendgrid" ? "apikey" : "",
      });
    },
    [patch],
  );

  const save = useCallback(async () => {
    if (draft === null) return;
    setSaving(true);
    try {
      const custom = draft.provider === "custom";
      const sandbox = draft.provider === "mailpit";
      const saved = await adminApi.updateEmailSettings({
        provider: draft.provider,
        ...(custom
          ? { host: draft.host, port: draft.port, secure: draft.secure }
          : {}),
        // The sandbox account is server-generated — no credentials to send.
        from: draft.from,
        username: sandbox ? "" : draft.username,
        ...(sandbox || draft.password === ""
          ? {}
          : { password: draft.password }),
        enabled: draft.enabled,
      });
      setSettings(saved);
      setDraft(toDraft(saved));
      setTestResult(null);
      toast.clear(TEST_TOAST_KEY);
      toast.success(t("admin.email.saved"));
    } catch (cause) {
      const message =
        cause instanceof ApiError && cause.messageText
          ? cause.messageText
          : t("admin.common.error");
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [draft, t, toast]);

  const sendTest = useCallback(async () => {
    setTesting(true);
    setTestResult(null);
    toast.clear(TEST_TOAST_KEY);
    try {
      const result = await adminApi.testEmailSettings({ to: testTo });
      // Older servers returned ok even when delivery was switched off.
      // Only that ambiguous reply needs the settings from before the POST.
      const legacySkip =
        result.ok && result.disabled === undefined && !settings?.enabled;
      const outcome = legacySkip
        ? { ok: false, disabled: true, error: null }
        : result;
      setTestResult(outcome);
      if (outcome.ok && !outcome.disabled) {
        toast.success(t("admin.email.test.ok"), { key: TEST_TOAST_KEY });
      }
      const fresh = await adminApi.getEmailSettings();
      setSettings(fresh);
    } catch (cause) {
      const message =
        cause instanceof ApiError && cause.messageText
          ? cause.messageText
          : t("admin.common.error");
      toast.error(message);
    } finally {
      setTesting(false);
    }
  }, [settings, t, testTo, toast]);

  if (phase === "loading")
    return <SettingsSkeleton testId="admin-email-skeleton" panels={3} />;
  if (phase === "error" || settings === null || draft === null) {
    return <ErrorState requestId={loadRequestId} onRetry={retry} />;
  }

  const preset = [...EMAIL_SMTP_PRESETS, ...EMAIL_SMTP_TEST_PRESETS].find(
    (p) => p.id === draft.provider,
  );
  const custom = draft.provider === "custom";
  const sandbox = draft.provider === "mailpit";
  const passwordStored = settings.hasPassword;
  const hostError = custom
    ? fieldError(t, draft.host, { required: true, max: 255 })
    : null;
  const portInvalid = custom && (draft.port < 1 || draft.port > 65535);
  // The sandbox fills a default From server-side, so it is not required there.
  const fromError = fieldError(t, draft.from, {
    required: !sandbox,
    max: 255,
  });
  const usernameError = sandbox
    ? null
    : fieldError(t, draft.username, { required: true, max: 255 });
  const passwordError = fieldError(t, draft.password, { max: 1024 });
  const testToError = fieldError(t, testTo, { required: true, email: true });
  // The sandbox needs nothing from the user — Mailpit takes no credentials.
  const saveDisabled =
    saving ||
    testing ||
    portInvalid ||
    (sandbox
      ? fromError !== null
      : fromError !== null ||
        usernameError !== null ||
        passwordError !== null ||
        hostError !== null);

  return (
    <div className="w-full max-w-3xl space-y-4 p-4">
      <PageHeader
        title={t("admin.email.title")}
        subtitle={t("admin.email.subtitle")}
      />

      <Panel className="space-y-3 p-4">
        <StatusBanner settings={settings} />
        <LastProbe settings={settings} />
        {!isOwner ? (
          <p className="text-ui-label text-muted-foreground">
            {t("admin.email.readonly")}
          </p>
        ) : null}
      </Panel>

      <Panel className="space-y-3 p-4">
        <p className="text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground">
          {t("admin.email.provider.title")}
        </p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {EMAIL_SMTP_PRESETS.map((item) => {
            const selected = draft.provider === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`admin-email-preset-${item.id}`}
                disabled={!isOwner}
                onClick={() => selectPreset(item.id)}
                className={`rounded-lg border px-3 py-2 text-left text-ui-label transition-colors ${
                  selected
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border bg-background/50 text-muted-foreground hover:bg-hover"
                } disabled:cursor-not-allowed disabled:opacity-60`}
              >
                <span className="block font-medium text-foreground">
                  {t(PRESET_LABEL_KEYS[item.id])}
                </span>
                <span className="block break-words">
                  {item.id === "custom"
                    ? t("admin.email.preset.customHint")
                    : `${item.host}:${item.port}`}
                </span>
              </button>
            );
          })}
        </div>

        <p className="pt-1 text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground">
          {t("admin.email.testproviders.title")}
        </p>
        <p className="text-ui-meta text-muted-foreground">
          {t("admin.email.testproviders.hint")}
        </p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {EMAIL_SMTP_TEST_PRESETS.map((item) => {
            const selected = draft.provider === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`admin-email-preset-${item.id}`}
                disabled={!isOwner}
                onClick={() => selectPreset(item.id)}
                className={`rounded-lg border px-3 py-2 text-left text-ui-label transition-colors ${
                  selected
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border bg-background/50 text-muted-foreground hover:bg-hover"
                } disabled:cursor-not-allowed disabled:opacity-60`}
              >
                <span className="block font-medium text-foreground">
                  {t(PRESET_LABEL_KEYS[item.id])}
                </span>
                <span
                  className="block break-words"
                  title={t("admin.email.preset.sandboxHint")}
                >
                  {t("admin.email.preset.sandboxHint")}
                </span>
              </button>
            );
          })}
        </div>

        {custom ? (
          <div className="grid grid-cols-2 gap-3">
            <Field
              label={t("admin.email.host")}
              error={hostError}
              counter={<CharCount value={draft.host} max={255} />}
            >
              <Input
                value={draft.host}
                maxLength={255}
                invalid={hostError !== null}
                disabled={!isOwner}
                data-testid="admin-email-host"
                onChange={(event) => patch({ host: event.target.value })}
              />
            </Field>
            <Field
              label={t("admin.email.port")}
              error={
                portInvalid
                  ? t("admin.validation.range", { min: 1, max: 65535 })
                  : null
              }
            >
              <Input
                type="number"
                min={1}
                max={65535}
                value={draft.port}
                invalid={portInvalid}
                disabled={!isOwner}
                data-testid="admin-email-port"
                onChange={(event) =>
                  patch({ port: Number(event.target.value) || 0 })
                }
              />
            </Field>
            <label className="flex items-center gap-2 text-ui-label text-muted-foreground">
              <Checkbox
                checked={draft.secure}
                disabled={!isOwner}
                onCheckedChange={(checked) => patch({ secure: checked })}
              />
              <span>{t("admin.email.secure")}</span>
            </label>
          </div>
        ) : null}

        <Field
          label={t("admin.email.from")}
          error={fromError}
          counter={<CharCount value={draft.from} max={255} />}
        >
          <Input
            value={draft.from}
            maxLength={255}
            invalid={fromError !== null}
            disabled={!isOwner}
            placeholder="Janosik <no-reply@example.com>"
            data-testid="admin-email-from"
            onChange={(event) => patch({ from: event.target.value })}
          />
        </Field>

        {sandbox ? (
          <p className="text-ui-meta text-muted-foreground">
            {t("admin.email.sandbox.hint")}
          </p>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                label={t("admin.email.username")}
                error={usernameError}
                counter={<CharCount value={draft.username} max={255} />}
              >
                <Input
                  value={draft.username}
                  maxLength={255}
                  invalid={usernameError !== null}
                  disabled={!isOwner}
                  placeholder={preset?.usernameHint ?? ""}
                  data-testid="admin-email-username"
                  onChange={(event) => patch({ username: event.target.value })}
                />
              </Field>
              <Field
                label={t("admin.email.password")}
                error={passwordError}
                counter={<CharCount value={draft.password} max={1024} />}
              >
                <Input
                  type="password"
                  value={draft.password}
                  maxLength={1024}
                  invalid={passwordError !== null}
                  disabled={!isOwner}
                  autoComplete="new-password"
                  placeholder={
                    passwordStored ? t("admin.email.password.saved") : undefined
                  }
                  data-testid="admin-email-password"
                  onChange={(event) => patch({ password: event.target.value })}
                />
              </Field>
            </div>
            <p className="text-ui-meta text-muted-foreground">
              {t("admin.email.password.hint")}{" "}
              {preset?.helpUrl ? (
                <a
                  href={preset.helpUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-(--agent-tone-primary) underline underline-offset-2"
                >
                  {t("admin.email.password.help")}
                </a>
              ) : null}
            </p>
          </>
        )}

        <label className="flex items-center gap-2 text-ui-label font-medium text-foreground max-lg:min-h-11">
          <Checkbox
            checked={draft.enabled}
            disabled={!isOwner}
            onCheckedChange={(checked) => patch({ enabled: checked })}
            data-testid="admin-email-enabled"
          />
          <span>{t("admin.email.enabled")}</span>
        </label>

        {isOwner ? (
          <Button
            size="sm"
            onClick={() => void save()}
            disabled={saveDisabled}
            className="max-lg:min-h-11"
            data-testid="admin-email-save"
          >
            {saving ? t("admin.email.saving") : t("admin.common.save")}
          </Button>
        ) : null}
      </Panel>

      <Panel className="space-y-3 p-4">
        <p className="text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground">
          {t("admin.email.test.title")}
        </p>
        {!settings.active ? (
          <p className="text-ui-meta text-muted-foreground">
            {t("admin.email.test.disabledHint")}
          </p>
        ) : null}
        <div className="flex flex-wrap items-start gap-2">
          <div className="flex flex-col gap-1">
            <Input
              type="email"
              value={testTo}
              disabled={!isOwner}
              placeholder="you@example.com"
              className="max-w-xs"
              invalid={testTo.trim() !== "" && testToError !== null}
              data-testid="admin-email-test-to"
              onChange={(event) => setTestTo(event.target.value)}
            />
            {testTo.trim() !== "" && testToError !== null ? (
              <span
                role="alert"
                className="text-ui-meta text-(--agent-tone-danger)"
              >
                {testToError}
              </span>
            ) : null}
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={!isOwner || testToError !== null || testing || saving}
            onClick={() => void sendTest()}
            data-testid="admin-email-test-send"
            className="max-lg:min-h-11"
          >
            {testing
              ? t("admin.email.test.checking")
              : settings.active
                ? t("admin.email.test.send")
                : t("admin.email.test.check")}
          </Button>
        </div>
        {testResult !== null ? (
          testResult.disabled ? (
            <p
              role="status"
              className="text-ui-label text-muted-foreground"
              data-testid="admin-email-test-disabled"
            >
              {t("admin.email.status.off")}
            </p>
          ) : testResult.ok ? (
            <p
              className="text-ui-label text-(--agent-tone-success)"
              data-testid="admin-email-test-ok"
            >
              {t("admin.email.test.ok")}
            </p>
          ) : (
            <p
              role="alert"
              className="text-ui-label text-(--agent-tone-danger)"
              data-testid="admin-email-test-failed"
            >
              {t("admin.email.test.failed", { error: testResult.error ?? "" })}
            </p>
          )
        ) : null}
      </Panel>

      {settings.webViewer !== null ? (
        <Panel className="space-y-3 p-4" data-testid="admin-email-webviewer">
          <p className="text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground">
            {t("admin.email.sandbox.inboxTitle")}
          </p>
          <p className="text-ui-meta text-muted-foreground">
            {t("admin.email.sandbox.note")}
          </p>
          <Button
            size="sm"
            variant="outline"
            asChild
            className="max-lg:min-h-11"
          >
            <a href={settings.webViewer.url} target="_blank" rel="noreferrer">
              <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              {t("admin.email.sandbox.open")}
            </a>
          </Button>
        </Panel>
      ) : null}
    </div>
  );
}
