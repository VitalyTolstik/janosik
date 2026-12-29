import { Check, Copy } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { localTransport } from "@/utils/transport-readiness";
import { useToast } from "@/components/Toast";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { appShareUrl } from "@/utils/app-path";
import { copyText } from "@/utils/clipboard";

/** Reserve room for copy feedback except on the tightest compact cards. */
export function BoardKey({
  children,
  kind,
  code,
  path,
  className,
}: {
  children: ReactNode;
  kind: "card" | "epic";
  code: string;
  path?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const [status, setStatus] = useState<"idle" | "copied" | "hidden">("idle");
  const copied = status === "copied";
  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setStatus("hidden"), 1200);
    return () => clearTimeout(timeout);
  }, [copied]);

  const copyCode = localTransport && code;
  const action = copyCode
    ? t(copied ? "desktop.keyCopied" : "desktop.copyKey")
    : copied
      ? t(kind === "card" ? "card.linkCopied" : "epic.linkCopied")
      : t(kind === "card" ? "card.copyLink" : "epic.copyLink");
  const label = `${action} ${code}`;
  return (
    <span
      className={cn(
        "group/key inline-flex items-center gap-0.5 @max-[14.5rem]/compact:gap-0",
        className,
      )}
      data-testid={kind === "card" ? "card-issue-key" : "board-epic-key"}
      onPointerEnter={status === "hidden" ? () => setStatus("idle") : undefined}
    >
      {children}
      {path && (
        <button
          type="button"
          data-testid={
            kind === "card" ? "board-copy-card-link" : "board-copy-epic-link"
          }
          aria-label={label}
          title={label}
          className={cn(
            "grid size-5 shrink-0 place-items-center rounded text-muted-foreground transition-opacity hover:bg-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring no-hover:hidden motion-reduce:transition-none",
            // Tight compact cards have room for one active action, not two empty slots.
            !copied &&
              "pointer-events-none opacity-0 @max-[14.5rem]/compact:w-0 @max-[14.5rem]/compact:focus-visible:w-5",
            status === "idle" &&
              "group-hover/key:pointer-events-auto group-hover/key:opacity-100 @max-[14.5rem]/compact:group-hover/key:w-5",
          )}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={async (event) => {
            event.stopPropagation();
            if (copied) return;
            if (await copyText(copyCode || appShareUrl(path)))
              setStatus("copied");
            else
              toast.error(
                t(
                  copyCode
                    ? "desktop.keyCopyError"
                    : kind === "card"
                      ? "card.linkCopyError"
                      : "epic.linkCopyError",
                ),
              );
          }}
        >
          {copied ? (
            <Check
              aria-hidden
              className="card-copy-success size-3.5 text-(--chip-green)"
            />
          ) : (
            <Copy aria-hidden className="size-3.5" />
          )}
        </button>
      )}
    </span>
  );
}
