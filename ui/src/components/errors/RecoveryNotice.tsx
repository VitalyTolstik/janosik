import {
  AlertTriangle,
  FileQuestion,
  LockKeyhole,
  WifiOff,
} from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

const icons = {
  connection: WifiOff,
  access: LockKeyhole,
  missing: FileQuestion,
  warning: AlertTriangle,
};

export function RecoveryNotice({
  kind,
  title,
  detail,
  actions,
  children,
  className,
  testId,
}: {
  kind: keyof typeof icons;
  title: string;
  detail?: string;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  testId?: string;
}) {
  const Icon = icons[kind];
  return (
    <div
      data-testid={testId}
      className={cn(
        "recovery-notice flex min-w-0 items-start gap-3 rounded-xl border border-border px-4 py-3.5 text-foreground",
        className,
      )}
      data-kind={kind}
    >
      <span
        className="recovery-notice-icon grid size-9 shrink-0 place-items-center rounded-lg border"
        aria-hidden="true"
      >
        <Icon className="size-[17px]" />
      </span>
      <div className="min-w-0 space-y-2">
        <div role="status" className="break-words">
          <p className="text-ui-body font-semibold">{title}</p>
          {detail ? (
            <p className="mt-0.5 text-ui-label text-muted-foreground">
              {detail}
            </p>
          ) : null}
        </div>
        {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
        {children}
      </div>
    </div>
  );
}
