import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { TriangleAlert } from "lucide-react";
import { createPortal } from "react-dom";
import { localTransport } from "@/utils/transport-readiness";

import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useOptionalWorkspacePanel } from "@/components/workspace/workspace-panel";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: string;
  /** Extra content between the description and the actions (TASK-177.17). */
  children?: ReactNode;
  /** Label for the confirm button, e.g. "Delete column". */
  confirmLabel: string;
  cancelLabel?: string;
  /** Renders the confirm button in the destructive style. */
  destructive?: boolean;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
  /**
   * Runs after the dialog closes, with Radix's default body-focus prevented.
   * Callers use it to restore focus to a control that survives the action
   * (the trigger is often unmounted by the command itself).
   */
  onClosed?: () => void;
  presentation?: "inline" | "panel";
}

/**
 * A small generic confirmation dialog (used for destructive actions like
 * deleting a card or a column).
 */
export function ConfirmDialog({
  open,
  title,
  description,
  children,
  confirmLabel,
  cancelLabel,
  destructive = false,
  onConfirm,
  onOpenChange,
  onClosed,
  presentation,
}: ConfirmDialogProps) {
  const { t } = useI18n();
  const workspace = useOptionalWorkspacePanel();

  const handleConfirm = () => {
    onConfirm();
    onOpenChange(false);
  };

  const actions = (
    <div className="mt-2 flex flex-wrap justify-end gap-2">
      <Button
        variant="outline"
        className="max-lg:h-11 no-hover:min-h-11"
        onClick={() => onOpenChange(false)}
      >
        {cancelLabel ?? t("common.cancel")}
      </Button>
      <Button
        variant={destructive ? "destructive" : "default"}
        className="max-lg:h-11 no-hover:min-h-11"
        onClick={handleConfirm}
      >
        {confirmLabel}
      </Button>
    </div>
  );
  if (workspace && presentation === "inline") {
    return open ? (
      <InlineConfirmation
        title={title}
        description={description}
        onCancel={() => onOpenChange(false)}
        onClosed={onClosed}
      >
        {children}
        {actions}
      </InlineConfirmation>
    ) : null;
  }
  if (workspace && localTransport && !presentation && open) {
    return (
      <DesktopConfirmation
        title={title}
        description={description}
        onOpenChange={onOpenChange}
        onClosed={onClosed}
      >
        {children}
        {actions}
      </DesktopConfirmation>
    );
  }
  if (workspace && (presentation === "panel" || localTransport)) {
    return (
      <WorkspaceDialog
        open={open}
        onOpenChange={onOpenChange}
        title={title}
        description={description}
        icon={TriangleAlert}
      >
        {children}
        {actions}
      </WorkspaceDialog>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-sm"
        onCloseAutoFocus={(event) => {
          if (onClosed === undefined) return;
          event.preventDefault();
          onClosed();
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? (
            <DialogDescription>{description}</DialogDescription>
          ) : null}
        </DialogHeader>
        {children}
        <DialogFooter>{actions}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DesktopConfirmation({
  title,
  description,
  onOpenChange,
  onClosed,
  children,
}: Pick<
  ConfirmDialogProps,
  "title" | "description" | "onOpenChange" | "onClosed" | "children"
>) {
  const workspace = useOptionalWorkspacePanel();
  // Capture the owner once. A suspended panel keeps its own prompts.
  const [host] = useState(() =>
    workspace?.outlet?.querySelector<HTMLElement>(
      "[data-workspace-panel]:not([hidden]) > [data-panel-confirmations]",
    ),
  );
  if (!host) {
    return (
      <WorkspaceDialog
        open
        title={title}
        description={description}
        onOpenChange={onOpenChange}
        icon={TriangleAlert}
      >
        {children}
      </WorkspaceDialog>
    );
  }
  return createPortal(
    <InlineConfirmation
      title={title}
      description={description}
      onCancel={() => onOpenChange(false)}
      onClosed={onClosed}
    >
      {children}
    </InlineConfirmation>,
    host,
  );
}

function InlineConfirmation({
  title,
  description,
  onCancel,
  onClosed,
  children,
}: {
  title: string;
  description?: string;
  onCancel: () => void;
  onClosed?: () => void;
  children: ReactNode;
}) {
  const titleId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const closed = useRef(onClosed);
  useLayoutEffect(() => {
    closed.current = onClosed;
  }, [onClosed]);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    ref.current?.querySelector("button")?.focus({ preventScroll: true });
    ref.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    return () => {
      if (closed.current) return closed.current();
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);
  return (
    <div
      ref={ref}
      role="group"
      aria-labelledby={titleId}
      className="my-2 max-h-[60dvh] shrink-0 overflow-y-auto rounded-lg border border-border bg-popover p-3"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <h3 id={titleId} className="text-ui-body font-semibold">
        {title}
      </h3>
      {description ? (
        <p className="mt-1 text-ui-label text-muted-foreground">
          {description}
        </p>
      ) : null}
      {children}
    </div>
  );
}
