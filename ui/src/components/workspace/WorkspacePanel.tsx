import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, X, type LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { isEditableTarget } from "@/utils/keyboard";
import { findOpenOverlay, isOverlayEvent } from "@/utils/overlay";

import {
  findWorkspaceFocusTarget,
  useWorkspacePanel,
  type PanelLeaveGuard,
} from "./workspace-panel";

interface WorkspacePanelProps {
  id: string;
  title: string;
  titleAction?: ReactNode;
  icon: LucideIcon;
  subtitle?: ReactNode;
  /** Accessible name when the visible title is an identifier (card key). */
  ariaLabel?: string;
  /** Card screens behave like a non-modal dialog; global panels stay asides. */
  role?: "dialog";
  testId?: string;
  /** Card screens keep the historical "Close" name used by deep-link flows. */
  closeLabel?: string;
  closeTestId?: string;
  closeRef?: RefObject<HTMLButtonElement>;
  /** Keep Tab in this workflow and reserve its header from toast overlap. */
  containFocus?: boolean;
  /** Reserve space beside this panel without trapping keyboard focus. */
  avoidToastOverlap?: boolean;
  preserveWhenNested?: boolean;
  dismissOnOutside?: boolean;
  /** Opt-in keyboard access for panels whose own content has no tab stops. */
  focusableScroll?: boolean;
  actions?: ReactNode;
  tabs?: ReactNode;
  footer?: ReactNode;
  /** Render the existing surface edge to edge within the common scrollport. */
  flush?: boolean;
  /** Let the child own the scrollport instead of the panel chrome. */
  fill?: boolean;
  onScrollRef?: RefObject<HTMLDivElement>;
  scrollClassName?: string;
  children: ReactNode;
  /** A nested screen can replace the content and receive initial focus. */
  viewKey?: string;
  initialFocusRef?: RefObject<HTMLElement>;
  onBack?: () => void;
  /** Guard close, Back and replacement. Call proceed after confirming in the panel. */
  onBeforeLeave?: PanelLeaveGuard;
  /** Return true after dismissing an inline prompt. */
  onEscape?: () => boolean;
}

function wrapPanelTab(event: KeyboardEvent, panel: HTMLElement) {
  const active = document.activeElement;
  if (!active || !panel.contains(active)) return;
  const stops = Array.from(
    panel.querySelectorAll<HTMLElement>(
      "a[href], button, input, select, textarea, [tabindex], [contenteditable]",
    ),
  ).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(":disabled") &&
      !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
      element.checkVisibility?.({ visibilityProperty: true }) !== false,
  );
  const direction = event.shiftKey
    ? Node.DOCUMENT_POSITION_PRECEDING
    : Node.DOCUMENT_POSITION_FOLLOWING;
  // Also handle programmatically focused headings (tabIndex=-1).
  if (
    stops.some((element) => active.compareDocumentPosition(element) & direction)
  )
    return;
  const target = event.shiftKey ? stops.at(-1) : stops[0];
  if (target) {
    event.preventDefault();
    target.focus();
  }
}

export function WorkspacePanel({
  id,
  title,
  titleAction,
  icon: Icon,
  subtitle,
  ariaLabel,
  role,
  testId,
  closeLabel,
  closeTestId,
  closeRef,
  containFocus,
  avoidToastOverlap,
  preserveWhenNested,
  dismissOnOutside = role !== "dialog",
  focusableScroll,
  actions,
  tabs,
  footer,
  flush,
  fill,
  onScrollRef,
  scrollClassName,
  children,
  viewKey,
  initialFocusRef,
  onBack,
  onBeforeLeave,
  onEscape,
}: WorkspacePanelProps) {
  const { t } = useI18n();
  const panel = useWorkspacePanel();
  const {
    panelId,
    open,
    instance,
    outlet,
    closePanel,
    requestLeave,
    registerLeaveGuard,
    routed,
    suspendedIds,
    localBack,
  } = panel;
  const active = panelId === id && open;
  const suspended = suspendedIds.includes(id);
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const wasSuspended = useRef(false);
  const panelRef = useRef<HTMLElement | null>(null);
  const setPanelRef = useCallback((node: HTMLElement | null) => {
    panelRef.current = node;
  }, []);
  const guardRef = useRef(onBeforeLeave);
  // A card panel is itself a non-modal dialog. Escape must still work when it
  // is the only overlay on screen, but not while a nested menu or confirm
  // dialog owns the key.
  const escapeOwnedByPanel = () =>
    (findOpenOverlay() ?? panelRef.current) === panelRef.current;

  useLayoutEffect(() => {
    guardRef.current = onBeforeLeave;
  }, [onBeforeLeave]);

  const hasGuard = onBeforeLeave !== undefined;
  useLayoutEffect(() => {
    if (!active || !hasGuard) return;
    return registerLeaveGuard((decision) => {
      if (guardRef.current) guardRef.current(decision);
      else decision.proceed();
    });
  }, [active, hasGuard, instance, registerLeaveGuard]);
  const requestClose = useCallback(() => closePanel(id), [closePanel, id]);
  const routeBack =
    routed?.id === id ? routed.back : active ? localBack : undefined;
  const back = useCallback(() => {
    // A nested local layer (for example an epic edit form or confirmation)
    // owns Back first; only an unhandled Back leaves the routed screen.
    if (onBack) requestLeave(onBack);
    else if (routeBack) routeBack();
  }, [onBack, requestLeave, routeBack]);
  const canGoBack = Boolean(routeBack || onBack);

  const isRouted = routed?.id === id;
  const initialFocusSelectors = isRouted
    ? routed.initialFocusSelectors
    : undefined;
  useLayoutEffect(() => {
    if (suspended) {
      wasSuspended.current = true;
      return;
    }
    if (!active) return;
    const previousFocus = wasSuspended.current ? lastFocus.current : null;
    wasSuspended.current = false;
    const focus = () => {
      (
        (initialFocusSelectors
          ? findWorkspaceFocusTarget(initialFocusSelectors)
          : null) ??
        (previousFocus?.isConnected ? previousFocus : null) ??
        initialFocusRef?.current ??
        panelRef.current?.querySelector<HTMLElement>(
          "[data-workspace-initial-focus]",
        ) ??
        titleRef.current
      )?.focus({
        preventScroll: true,
      });
    };
    // Routed views wait for navigation to remember their opener.
    if (!isRouted) focus();
    // A compact menu may still be releasing its focus scope.
    const frame = window.requestAnimationFrame(() => {
      if (!panelRef.current?.contains(document.activeElement)) focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    active,
    initialFocusRef,
    initialFocusSelectors,
    instance,
    isRouted,
    suspended,
    viewKey,
  ]);

  useEffect(() => {
    if (!active) return;
    let pendingEscape: number | undefined;
    const escape = () => {
      if (!onEscape?.()) requestClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !escapeOwnedByPanel())
        return;
      if (event.key === "Tab" && containFocus && panelRef.current) {
        wrapPanelTab(event, panelRef.current);
      } else if (event.key === "Escape") {
        // The global palette owns Escape as soon as it is visible, including
        // the frame before focus moves from the underlying board to its input.
        if (
          id === "search" ||
          (event.target instanceof Node && outlet?.contains(event.target))
        ) {
          event.preventDefault();
          escape();
        } else {
          // A desktop board control or drag can consume Escape at window.
          // Wait until dispatch completes before applying the panel fallback.
          window.clearTimeout(pendingEscape);
          pendingEscape = window.setTimeout(() => {
            if (!event.defaultPrevented && escapeOwnedByPanel()) escape();
          }, 0);
        }
      } else if (
        canGoBack &&
        event.altKey &&
        event.key === "ArrowLeft" &&
        !isEditableTarget(event.target)
      ) {
        event.preventDefault();
        back();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      window.clearTimeout(pendingEscape);
    };
  }, [
    active,
    back,
    canGoBack,
    containFocus,
    id,
    outlet,
    onEscape,
    requestClose,
  ]);

  useEffect(() => {
    if (!active || !outlet || !dismissOnOutside) return;
    let pressedOutside = false;
    let overlayAtPress = false;
    let pointerUrl = "";
    const isOutside = (event: Event) =>
      !isOverlayEvent(event) &&
      !event
        .composedPath()
        .some(
          (target) =>
            target === outlet ||
            (target instanceof HTMLElement &&
              target.hasAttribute("data-workspace-keep-open")),
        );
    const onPointerDown = (event: PointerEvent) => {
      pointerUrl = window.location.href;
      // A click that dismisses an open overlay (menu, popover) lands on its
      // backdrop: neither the panel nor an overlay surface. Whether the same
      // click still sees that backdrop as its target depends on how fast the
      // overlay unmounted, so the panel must not guess from the click alone —
      // remember that an overlay was open at press time and treat the
      // dismissing click as "close the overlay", not "close the panel".
      const overlay = findOpenOverlay();
      overlayAtPress = overlay !== undefined && overlay !== panelRef.current;
      pressedOutside =
        event.isPrimary && event.button === 0 && isOutside(event);
    };
    const onClick = (event: MouseEvent) => {
      const dismiss =
        pressedOutside &&
        event.detail > 0 &&
        !event.defaultPrevented &&
        window.location.href === pointerUrl &&
        !overlayAtPress &&
        isOutside(event);
      pressedOutside = false;
      overlayAtPress = false;
      if (dismiss) closePanel(id, { restoreFocus: false });
    };

    // Arm dismissal on pointerdown, but wait for the click so the board can
    // finish a tap or suppress the click after a drag.
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("click", onClick);
    };
  }, [active, closePanel, dismissOnOutside, id, outlet]);

  if ((panelId !== id && !suspended) || !outlet) return null;

  // `dialog` is not allowed on <aside>. A section keeps the semantic
  // header/footer landmarks scoped while exposing the non-modal dialog role.
  const Root = role === "dialog" ? "section" : "aside";
  return createPortal(
    <Root
      ref={setPanelRef}
      className="workspace-panel"
      role={role}
      aria-modal={role === "dialog" ? false : undefined}
      aria-label={ariaLabel}
      aria-hidden={suspended || undefined}
      aria-labelledby={ariaLabel ? undefined : titleId}
      data-workspace-panel=""
      data-workspace-contain-focus={containFocus ? "" : undefined}
      data-workspace-avoid-toast={
        containFocus || avoidToastOverlap ? "" : undefined
      }
      hidden={suspended}
      onFocusCapture={(event) => {
        if (event.target instanceof HTMLElement)
          lastFocus.current = event.target;
      }}
      data-testid={testId}
    >
      {/* A sectioning element scopes the header/footer landmarks so the card
          panel never duplicates the app banner/contentinfo. `display: contents`
          keeps the header/footer as direct flex items of the panel. */}
      <section className="workspace-panel-scope">
        <header
          className="workspace-panel-header"
          data-title-action={titleAction ? "" : undefined}
        >
          {canGoBack ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="workspace-panel-button"
              aria-label={t("workspacePanel.back")}
              onClick={back}
            >
              <ArrowLeft aria-hidden="true" />
            </Button>
          ) : null}
          <span className="workspace-panel-icon" aria-hidden="true">
            <Icon size={17} strokeWidth={1.8} />
          </span>
          <div className="min-w-0 flex-1">
            <div className={cn(titleAction && "flex items-center gap-1")}>
              <h2
                id={titleId}
                ref={titleRef}
                tabIndex={-1}
                className="min-w-0 text-ui-title font-bold tracking-[-0.02em] wrap-anywhere outline-none"
              >
                {title}
              </h2>
              {titleAction}
            </div>
            {subtitle !== undefined ? (
              <div
                className={cn(
                  "mt-0.5 text-ui-meta text-muted-foreground",
                  titleAction && "truncate",
                )}
              >
                {subtitle}
              </div>
            ) : null}
          </div>
          {actions}
          <Button
            ref={closeRef}
            type="button"
            variant="ghost"
            size="icon"
            className="workspace-panel-button"
            aria-label={closeLabel ?? t("workspacePanel.close")}
            data-testid={closeTestId}
            onClick={requestClose}
          >
            <X aria-hidden="true" />
          </Button>
        </header>
      </section>
      {tabs ? <div className="workspace-panel-tabs">{tabs}</div> : null}
      <div
        key={viewKey}
        ref={onScrollRef}
        className={cn(
          "workspace-panel-scroll",
          fill && "workspace-panel-scroll--fill",
          scrollClassName,
        )}
        data-workspace-scroll={fill ? undefined : "self"}
        tabIndex={focusableScroll ? 0 : undefined}
        aria-label={
          focusableScroll ? t("workspacePanel.scrollLabel") : undefined
        }
      >
        <div
          className={cn(
            flush ? "workspace-panel-flush" : "workspace-panel-content",
            fill && flush && "workspace-panel-flush--fill",
          )}
        >
          {children}
        </div>
      </div>
      <div
        data-panel-confirmations=""
        className="max-h-[50dvh] shrink-0 overflow-y-auto empty:hidden"
      />
      {footer ? (
        <section className="workspace-panel-scope">
          <footer className="workspace-panel-footer">{footer}</footer>
        </section>
      ) : null}
    </Root>,
    outlet,
    suspended || preserveWhenNested ? id : instance,
  );
}
