import { createContext, useContext } from "react";

export interface PanelLeaveDecision {
  proceed: () => void;
  cancel: () => void;
}

export type PanelLeaveGuard = (decision: PanelLeaveDecision) => void;

export interface WorkspaceRoutePanel {
  id: string;
  close: (restoreFocus: boolean) => void;
  back?: () => void;
  initialFocusSelectors?: readonly string[];
}

interface WorkspacePanelController {
  panelId: string | null;
  open: boolean;
  instance: number | string;
  suspendedIds: readonly string[];
  routed?: WorkspaceRoutePanel;
  boardSearch: string;
  back?: () => void;
  localBack?: () => void;
  outlet: HTMLDivElement | null;
  openPanel: (
    id: string,
    origin?: HTMLElement | null,
    onCancel?: () => void,
    nested?: boolean,
  ) => void | (() => void);
  closePanel: (id: string, options?: { restoreFocus: boolean }) => void;
  releasePanel: (id: string) => void;
  clearLocalPanel: () => void;
  requestLeave: (
    action: () => void,
    onCancel?: () => void,
  ) => void | (() => void);
  hasLeaveGuard: () => boolean;
  registerLeaveGuard: (guard: PanelLeaveGuard) => () => void;
}

export const WorkspacePanelContext =
  createContext<WorkspacePanelController | null>(null);

export function findWorkspaceFocusTarget(selectors: readonly string[]) {
  for (const selector of selectors) {
    const target = document.querySelector<HTMLElement>(selector);
    if (
      target?.getClientRects().length &&
      !target.closest('[inert], [aria-hidden="true"]')
    )
      return target;
  }
}

export function useOptionalWorkspacePanel() {
  return useContext(WorkspacePanelContext);
}

export function useWorkspacePanel() {
  const controller = useOptionalWorkspacePanel();
  if (!controller) throw new Error("Workspace panels require BoardWorkspace.");
  return controller;
}
