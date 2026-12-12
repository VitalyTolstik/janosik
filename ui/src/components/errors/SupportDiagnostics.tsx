import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { supportRequestId } from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { copyText } from "@/utils/clipboard";

const COPY = {
  en: {
    support: "Support code",
    copy: "Copy",
    copied: "Copied",
    failed: "Select and copy the code manually.",
  },
  ru: {
    support: "Код для поддержки",
    copy: "Скопировать",
    copied: "Скопировано",
    failed: "Выделите и скопируйте код вручную.",
  },
};

function supportCopy() {
  return document.documentElement.lang.toLowerCase().startsWith("ru")
    ? COPY.ru
    : COPY.en;
}

/** Only rendered within authenticated admin tools. */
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
