import {
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import type { LucideIcon } from "lucide-react";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { useI18n } from "@/i18n";

import { WorkspacePanel } from "./WorkspacePanel";
import {
  useOptionalWorkspacePanel,
  useWorkspacePanel,
  type PanelLeaveGuard,
} from "./workspace-panel";

interface WorkspaceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  icon: LucideIcon;
  description?: string;
  subtitle?: ReactNode;
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  testId?: string;
  closeTestId?: string;
  closeLabel?: string;
  closeRef?: RefObject<HTMLButtonElement>;
  containFocus?: boolean;
  returnFocusRef?: RefObject<HTMLElement>;
  initialFocusRef?: RefObject<HTMLElement>;
  onBeforeLeave?: PanelLeaveGuard;
  onEscape?: () => boolean;
  onBack?: () => void;
  actions?: ReactNode;
  fill?: boolean;
  hideClose?: boolean;
  nested?: boolean;
  dismissOnOutside?: boolean;
}

/** Present a controlled surface in the shared outlet when hosted on a board. */
export function WorkspaceDialog(props: WorkspaceDialogProps) {
  const workspace = useOptionalWorkspacePanel();
  const { open, onOpenChange, title, description, className, children } = props;
  if (workspace) return <WorkspaceDialogPanel {...props} />;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={className}
        data-testid={props.testId}
        hideClose={props.hideClose}
        onOpenAutoFocus={(event) => {
          if (!props.initialFocusRef?.current) return;
          event.preventDefault();
          props.initialFocusRef.current.focus();
        }}
        onCloseAutoFocus={(event) => {
          if (!props.returnFocusRef?.current) return;
          event.preventDefault();
          props.returnFocusRef.current.focus();
        }}
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">
          {description ?? title}
        </DialogDescription>
        {children}
      </DialogContent>
    </Dialog>
  );
}

function WorkspaceDialogPanel({
  open,
  onOpenChange,
  title,
  icon,
  description,
  subtitle,
  children,
  contentClassName,
  testId,
  closeTestId,
  closeLabel,
  closeRef,
  containFocus,
  returnFocusRef,
  initialFocusRef,
  onBeforeLeave,
  onEscape,
  onBack,
  actions,
  fill,
  nested,
  dismissOnOutside,
}: WorkspaceDialogProps) {
  const id = useId();
  const { t } = useI18n();
  const workspace = useWorkspacePanel();
  const { panelId, open: panelOpen, releasePanel, suspendedIds } = workspace;
  const active = panelId === id && panelOpen;
  const suspended = suspendedIds.includes(id);
  const owned = useRef(false);
  const host = useRef(workspace);
  const change = useRef(onOpenChange);

  useLayoutEffect(() => {
    host.current = workspace;
    change.current = onOpenChange;
  }, [workspace, onOpenChange]);

  useLayoutEffect(() => {
    if (!open) return;
    const cancel = host.current.openPanel(
      id,
      returnFocusRef?.current,
      () => change.current(false),
      nested,
    );
    return () => {
      cancel?.();
      releasePanel(id);
    };
  }, [id, nested, open, releasePanel, returnFocusRef]);

  useLayoutEffect(() => {
    if (open && owned.current && !active && !suspended) change.current(false);
    owned.current = active || suspended;
  }, [active, open, suspended]);

  if (!open) return null;

  return (
    <WorkspacePanel
      id={id}
      title={title}
      icon={icon}
      subtitle={subtitle ?? description}
      role="dialog"
      testId={testId}
      closeLabel={closeLabel ?? t("common.close")}
      closeTestId={closeTestId}
      closeRef={closeRef}
      containFocus={containFocus}
      preserveWhenNested
      dismissOnOutside={dismissOnOutside}
      initialFocusRef={initialFocusRef}
      onBeforeLeave={onBeforeLeave}
      onEscape={onEscape}
      onBack={onBack}
      actions={actions}
      fill={fill}
      flush={fill}
    >
      <div className={contentClassName}>{children}</div>
    </WorkspacePanel>
  );
}
