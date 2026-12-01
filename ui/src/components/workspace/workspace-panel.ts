import { createContext, useContext } from "react";

export interface PanelLeaveDecision {
  proceed: () => void;
  cancel: () => void;
}

export type PanelLeaveGuard = (decision: PanelLeaveDecision) => void;

interface WorkspacePanelController {
  panelId: string | null;
  open: boolean;
  instance: number;
  outlet: HTMLDivElement | null;
  openPanel: (id: string, origin?: HTMLElement | null) => void;
  closePanel: (id: string, options?: { restoreFocus: boolean }) => void;
  requestLeave: (
    action: () => void,
    onCancel?: () => void,
  ) => void | (() => void);
  hasLeaveGuard: () => boolean;
  registerLeaveGuard: (guard: PanelLeaveGuard) => () => void;
}

export const WorkspacePanelContext =
  createContext<WorkspacePanelController | null>(null);

export function useWorkspacePanel() {
  const controller = useContext(WorkspacePanelContext);
  if (!controller) throw new Error("Workspace panels require BoardWorkspace.");
  return controller;
}
