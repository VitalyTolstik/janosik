import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useLocation } from "react-router-dom";

import { useMediaQuery } from "@/hooks/use-media-query";

import {
  WorkspacePanelContext,
  type WorkspaceRoutePanel,
  type PanelLeaveDecision,
  type PanelLeaveGuard,
} from "./workspace-panel";
import "./board-workspace.css";

const MOTION_MS = 260;
const MOBILE_QUERY = "(max-width: 720px)";

interface PanelState {
  id: string;
  routeKey: string;
  origin: HTMLElement | null;
  open: boolean;
  instance: number;
}

export function BoardWorkspace({
  chrome,
  children,
  routePanel,
  routeKey: screenKey = "",
  boardSearch = "",
  back,
}: {
  chrome: ReactNode;
  children?: ReactNode;
  routePanel?: WorkspaceRoutePanel;
  routeKey?: string;
  boardSearch?: string;
  back?: () => void;
}) {
  const { pathname } = useLocation();
  const routeKey = pathname + screenKey;
  const mobile = useMediaQuery(MOBILE_QUERY);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [outlet, setOutlet] = useState<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const leaveGuard = useRef<PanelLeaveGuard | null>(null);
  const pendingLeave = useRef<PanelLeaveDecision | null>(null);
  const [panel, setPanel] = useState<PanelState | null>(null);

  // Filters may change without resetting the local panel, but a different
  // destination takes its place.
  const current = panel?.routeKey === routeKey ? panel : null;
  if (panel && !current) setPanel(null);
  const routed = current?.open === true ? undefined : routePanel;
  const open = routed !== undefined || current?.open === true;
  const panelId = routed?.id ?? current?.id ?? null;
  const instance = routed?.id ?? current?.instance ?? 0;
  const pageInert = open && mobile;

  const registerLeaveGuard = useCallback((guard: PanelLeaveGuard) => {
    leaveGuard.current = guard;
    return () => {
      if (leaveGuard.current === guard) leaveGuard.current = null;
    };
  }, []);

  const hasLeaveGuard = useCallback(() => leaveGuard.current !== null, []);

  const requestLeave = useCallback(
    (action: () => void, onCancel?: () => void) => {
      pendingLeave.current?.cancel();
      const guard = leaveGuard.current;
      if (!guard) {
        action();
        return;
      }

      const settle = (confirmed: boolean) => {
        if (pendingLeave.current !== decision) return;
        pendingLeave.current = null;
        if (confirmed && leaveGuard.current === guard) action();
        else onCancel?.();
      };
      const decision: PanelLeaveDecision = {
        proceed: () => settle(true),
        cancel: () => settle(false),
      };
      pendingLeave.current = decision;
      guard(decision);
      // A router attempt can be superseded without resetting its successor.
      return () => {
        if (pendingLeave.current === decision) pendingLeave.current = null;
      };
    },
    [],
  );

  const openPanel = useCallback(
    (id: string, origin?: HTMLElement | null) => {
      if (routePanel || (open && panelId === id)) return;

      const focused = document.activeElement;
      const opener =
        origin ?? (focused instanceof HTMLElement ? focused : null);
      const replaceFromPanel = Boolean(
        opener?.closest("[data-workspace-panel]"),
      );
      requestLeave(() => {
        setPanel((previous) => ({
          id,
          routeKey,
          origin: replaceFromPanel ? (previous?.origin ?? null) : opener,
          open: true,
          instance: (previous?.instance ?? 0) + 1,
        }));
      });
    },
    [open, panelId, requestLeave, routeKey, routePanel],
  );

  const closePanel = useCallback(
    (id: string, { restoreFocus = true } = {}) => {
      if (!open || panelId !== id) return;
      // An outside click can also start a guarded navigation or panel switch.
      if (!restoreFocus && pendingLeave.current) return;
      if (routed?.id === id) {
        routed.close(restoreFocus);
        return;
      }
      requestLeave(() => {
        setPanel((previous) =>
          previous?.open &&
          previous.id === id &&
          previous.instance === instance &&
          previous.routeKey === routeKey
            ? {
                ...previous,
                open: false,
                origin: restoreFocus ? previous.origin : null,
              }
            : previous,
        );
      });
    },
    [instance, open, panelId, requestLeave, routeKey, routed],
  );

  useLayoutEffect(() => {
    // React 18 does not forward the boolean inert attribute.
    pageRef.current?.toggleAttribute("inert", pageInert);
    outlet?.toggleAttribute("inert", !open);
    if (
      !open &&
      current?.open === false &&
      current.origin?.isConnected &&
      !current.origin.closest('[inert], [aria-hidden="true"]')
    ) {
      current.origin.focus({ preventScroll: true });
    }
  }, [current, open, outlet, pageInert]);

  useEffect(() => {
    if (!panel || panel.open) return;
    // Unmount the closed view after its slide, even if an interrupted
    // transition never emits transitionend. A reopened view gets fresh state.
    const timer = window.setTimeout(
      () => setPanel((previous) => (previous === panel ? null : previous)),
      reducedMotion ? 0 : MOTION_MS,
    );
    return () => window.clearTimeout(timer);
  }, [panel, reducedMotion]);

  const controller = useMemo(
    () => ({
      panelId,
      open,
      outlet,
      instance,
      routed,
      back,
      boardSearch,
      openPanel,
      closePanel,
      requestLeave,
      hasLeaveGuard,
      registerLeaveGuard,
    }),
    [
      panelId,
      open,
      outlet,
      instance,
      routed,
      back,
      boardSearch,
      openPanel,
      closePanel,
      requestLeave,
      hasLeaveGuard,
      registerLeaveGuard,
    ],
  );

  return (
    <WorkspacePanelContext.Provider value={controller}>
      {chrome}
      <div
        className="board-workspace"
        data-testid="board-workspace"
        data-panel-open={open}
        style={
          { "--workspace-panel-motion": `${MOTION_MS}ms` } as CSSProperties
        }
      >
        <div
          ref={pageRef}
          className="board-workspace-page"
          data-workspace-page=""
          aria-hidden={pageInert || undefined}
        >
          {children}
        </div>
        <div
          ref={setOutlet}
          className="board-workspace-outlet"
          aria-hidden={!open || undefined}
        />
      </div>
    </WorkspacePanelContext.Provider>
  );
}
