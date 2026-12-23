import { useId, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";

import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { copyText } from "@/utils/clipboard";

/** The plaintext stays in the mounted panel only, never in the key list or URL. */
export function TokenReveal({
  token,
  onDone,
  replaced = false,
  children,
}: {
  token: string;
  onDone: () => void;
  replaced?: boolean;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const warning = useId();

  const copy = async () => {
    if (!(await copyText(token))) {
      toast.error(t("account.tokens.copyFailed"));
      return;
    }
    setCopied(true);
    toast.success(t("account.tokens.copied"));
  };

  return (
    <section
      className="space-y-4"
      data-testid={replaced ? "token-replace-view" : "token-create-view"}
    >
      <header className="space-y-1">
        <h3 className="text-ui-heading font-semibold">
          {t("account.tokens.revealTitle")}
        </h3>
        <p id={warning} className="text-ui-body text-muted-foreground">
          {replaced ? t("account.tokens.replaceDone") + " " : null}
          {t("account.tokens.revealWarning")}
        </p>
      </header>
      <div className="flex items-start gap-2 rounded-md border bg-muted/40 p-3">
        <code
          data-testid="token-reveal"
          className="min-w-0 flex-1 break-all font-mono text-ui-meta text-foreground"
        >
          {token}
        </code>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          data-testid="token-copy"
          aria-label={t("account.tokens.copy")}
          aria-describedby={warning}
          autoFocus
          className="max-lg:min-h-11 max-lg:min-w-11"
          onClick={() => void copy()}
        >
          {copied ? (
            <Check className="h-4 w-4 text-success" aria-hidden />
          ) : (
            <Copy className="h-4 w-4" aria-hidden />
          )}
        </Button>
      </div>
      {children}
      <div
        className={
          children
            ? "sticky bottom-0 flex justify-end border-t bg-surface py-3"
            : "flex justify-end"
        }
      >
        <Button
          type="button"
          className="max-lg:min-h-11"
          data-testid="token-done"
          onClick={onDone}
        >
          {t("account.tokens.done")}
        </Button>
      </div>
    </section>
  );
}
