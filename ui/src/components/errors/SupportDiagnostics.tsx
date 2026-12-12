import { useState } from "react";
import { Check, ChevronDown, Copy } from "lucide-react";
import { supportRequestId } from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { copyText } from "@/utils/clipboard";
import type { FailureDiagnostics } from "@/utils/failure-diagnostics";
import { version } from "../../../package.json";

const COPY = {
  en: {
    details: "Details",
    support: "Support code",
    copy: "Copy",
    copied: "Copied",
    failed: "Select and copy the code manually.",
    version: "App version",
    api: "Server error",
    network: "Connection unavailable",
    timeout: "Request timed out",
    browser: "Browser error",
    missing: "Unknown route",
  },
  ru: {
    details: "Подробности",
    support: "Код для поддержки",
    copy: "Скопировать",
    copied: "Скопировано",
    failed: "Выделите и скопируйте код вручную.",
    version: "Версия приложения",
    api: "Ошибка сервера",
    network: "Нет связи с сервером",
    timeout: "Истекло время ожидания",
    browser: "Ошибка в браузере",
    missing: "Неизвестный адрес",
  },
};

function supportCopy() {
  return document.documentElement.lang.toLowerCase().startsWith("ru")
    ? COPY.ru
    : COPY.en;
}

export function SupportCode({ requestId: value }: { requestId?: string }) {
  const requestId = supportRequestId(value);
  const [result, setResult] = useState<{ id: string; ok: boolean }>();
  const copied = result?.id === requestId && result?.ok;
  const t = supportCopy();
  if (!requestId) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-start text-ui-label text-foreground">
      <div className="min-w-0">
        <p className="font-medium text-muted-foreground">{t.support}</p>
        <code
          className="mt-1 block select-all break-all font-mono text-[11px] sm:text-ui-label"
          data-testid="support-request-id"
        >
          {requestId}
        </code>
      </div>
      <Button
        size="sm"
        type="button"
        variant="outline"
        onClick={async () => {
          const ok = await copyText(requestId);
          setResult({ id: requestId, ok });
        }}
      >
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
        {copied ? t.copied : t.copy}
      </Button>
      {result?.id === requestId && !result.ok ? (
        <p role="status" className="w-full text-muted-foreground">
          {t.failed}
        </p>
      ) : null}
    </div>
  );
}

/** The fallback can render before the language, auth or workspace providers. */
export function SupportDiagnostics({
  failure,
}: {
  failure: FailureDiagnostics;
}) {
  const t = supportCopy();
  const requestId = supportRequestId(failure.requestId);
  return (
    <details
      className="group mt-5 border-t border-border pt-3 text-start"
      data-testid="support-diagnostics"
    >
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded text-ui-label font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronDown
          className="size-4 -rotate-90 group-open:rotate-0"
          aria-hidden
        />
        {t.details}
      </summary>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/70 p-3 text-ui-label">
        {requestId ? (
          <SupportCode requestId={requestId} />
        ) : (
          <>
            <p>{t[failure.kind]}</p>
            <p className="text-muted-foreground">
              {t.version} {version}
            </p>
          </>
        )}
      </div>
    </details>
  );
}
