import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  Activity,
  ArrowUpRight,
  Bot,
  History,
  Inbox,
  Settings2,
} from "lucide-react";

import { AgentControlFooterContext } from "@/components/agents/agent-control-footer-context";
import {
  useWorkspaceScroll,
  type WorkspaceScrollPositions,
} from "@/components/workspace/use-workspace-scroll";
import { useWorkspacePanel } from "@/components/workspace/workspace-panel";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { routes } from "@/routes";
import { useBoardLive } from "@/store/board-live";
import { useBoardAccess, useBoardState } from "@/store/BoardContext";
import { useMediaQuery } from "@/hooks/use-media-query";
import { ApprovalsPanel } from "./ApprovalsPanel";
import { PausePanel } from "./PausePanel";
import { RunsPanel } from "./RunsPanel";
import { useBoardApprovalQueue } from "./use-board-approval-queue";
import "./agent-control.css";

export type BoardAgentsTab = "inbox" | "live" | "runs";

function tabFromParam(value: string | null): BoardAgentsTab {
  return value === "live" || value === "runs" ? value : "inbox";
}

const TAB_KEYS = {
  inbox: "agentControl.shell.inbox",
  live: "agentControl.shell.live",
  runs: "agentControl.shell.runs",
} as const;

/**
 * RP-05: board-scoped agent control in the shared right workspace panel.
 *
 * The old AgentControlDialog owned a full-screen modal shell around three
 * independent panels. This component keeps the same Approvals / Live / Runs
 * components and their server/permission behaviour, but mounts them in the
 * common WorkspacePanel: one right-hand surface, one close/back contract and
 * the same durable `?agents=inbox|live|runs` deep links.
 */
export function BoardAgentsPanel({
  scroll,
  scrollKey,
}: {
  scroll: WorkspaceScrollPositions;
  scrollKey: string;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const mobilePanel = useMediaQuery("(max-width: 720px)");
  const { board } = useBoardState();
  const { role } = useBoardAccess();
  const live = useBoardLive();
  const boardId = board?.id;
  const [params, setParams] = useSearchParams();
  const scrollRef = useRef<HTMLDivElement>(null);
  const { outlet } = useWorkspacePanel();
  useWorkspaceScroll(scrollRef, scrollKey, scroll, undefined, outlet);

  // Keep the fixed toast stack clear of the panel's close control. The old
  // modal published this inset from `.ac-head`; the shared panel header has
  // its own height, so measure the real header instead of guessing.
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.agentControlOpen = "true";
    let panel: HTMLElement | null = null;
    let resize: ResizeObserver | null = null;
    let mutation: MutationObserver | null = null;
    const sync = () => {
      const header = panel?.querySelector<HTMLElement>(
        ".workspace-panel-header",
      );
      const rect = header?.getBoundingClientRect();
      const inset =
        rect !== undefined && rect.height > 0
          ? Math.max(0, Math.ceil(rect.bottom + 8))
          : 0;
      root.style.setProperty("--janosik-toast-top-inset", `${inset}px`);
    };
    const attach = (): boolean => {
      const next = document.querySelector<HTMLElement>(
        '[data-testid="agent-control-dialog"]',
      );
      if (next === null) return false;
      panel = next;
      resize = new ResizeObserver(sync);
      resize.observe(panel);
      mutation = new MutationObserver(sync);
      mutation.observe(panel, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "aria-hidden"],
      });
      sync();
      return true;
    };
    const bodyObserver = new MutationObserver(() => {
      if (attach()) bodyObserver.disconnect();
    });
    if (!attach()) {
      bodyObserver.observe(document.body, { childList: true, subtree: true });
    }
    window.addEventListener("resize", sync);
    return () => {
      bodyObserver.disconnect();
      mutation?.disconnect();
      resize?.disconnect();
      window.removeEventListener("resize", sync);
      delete root.dataset.agentControlOpen;
      root.style.removeProperty("--janosik-toast-top-inset");
    };
  }, []);

  const requestedTab = tabFromParam(params.get("agents"));
  const tab: BoardAgentsTab =
    role !== "ADMIN" && requestedTab === "inbox" ? "live" : requestedTab;
  const selectedApproval = tab === "inbox" ? params.get("approval") : null;
  const selectedRun = tab === "runs" ? params.get("run") : null;
  const detail =
    selectedApproval !== null
      ? "approval"
      : selectedRun !== null
        ? "run"
        : null;

  // A member can open an old `?agents=inbox` link (or be sent one). Normalise
  // it to the read-only Live tab instead of rendering a 403 queue.
  useEffect(() => {
    if (role === undefined || role === "ADMIN" || requestedTab !== "inbox") {
      return;
    }
    const next = new URLSearchParams(params);
    next.set("agents", "live");
    next.delete("approval");
    setParams(next, { replace: true });
  }, [params, requestedTab, role, setParams]);

  // The Approvals queue is only read on the Inbox tab. The hook itself is
  // unconditional (Rules of Hooks); the `enabled` flag keeps it idle on the
  // other tabs.
  const approvals = useBoardApprovalQueue(
    boardId,
    role === "ADMIN" && tab === "inbox",
  );

  const tabsRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLButtonElement>(null);
  const [footerHost, setFooterHost] = useState<HTMLDivElement | null>(null);
  const [footerActive, setFooterActive] = useState(false);
  useEffect(() => {
    if (footerHost === null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the host ref is intentionally the source of truth
      setFooterActive(false);
      return;
    }
    // Informational notes (empty queue / mobile hint) can share the footer
    // with the policy and all-agents links. Only an actionable footer (the
    // decision form, rollback, pause/resume) replaces them.
    const sync = () =>
      setFooterActive(footerHost.querySelector("button") !== null);
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(footerHost, { childList: true });
    return () => observer.disconnect();
  }, [footerHost]);

  // Opening a detail replaces the focused list row. Move focus to the stable
  // panel heading so keyboard focus never falls to BODY.
  useEffect(() => {
    if (detail === null) return;
    const frame = window.requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(
          '[data-testid="agent-control-dialog"] .workspace-panel-header h2',
        )
        ?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [detail]);

  const selectTab = (nextTab: BoardAgentsTab) => {
    const next = new URLSearchParams(params);
    next.set("agents", nextTab);
    next.delete("approval");
    next.delete("run");
    setParams(next, { replace: true });
  };

  const closeDetail = () => {
    const next = new URLSearchParams(params);
    next.delete("approval");
    next.delete("run");
    setParams(next, { replace: true });
  };

  const openPolicy = () => {
    if (boardId === undefined) return;
    window.dispatchEvent(
      new CustomEvent("janosik:open-board-settings", {
        detail: { boardId, section: "agents" as const },
      }),
    );
  };

  const openAllAgents = () => {
    const next = new URLSearchParams();
    if (boardId !== undefined) next.set("board", boardId);
    navigate({ pathname: routes.agents, search: next.toString() });
  };

  const boardPaused =
    live.agentControl.getBoardPause(boardId)?.paused ??
    (board?.agentsPausedAt !== undefined && board.agentsPausedAt !== null);

  // The compact tab strip can be narrower than three RU labels. Keep the
  // selected tab in view instead of clipping its right border.
  useEffect(() => {
    const list = tabsRef.current;
    if (list === null) return;
    const keepActiveVisible = () => {
      const active = activeTabRef.current;
      if (active === null) return;
      const listRect = list.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      if (activeRect.left < listRect.left) {
        list.scrollLeft -= listRect.left - activeRect.left;
      } else if (activeRect.right > listRect.right) {
        list.scrollLeft += activeRect.right - listRect.right;
      }
    };
    keepActiveVisible();
    const observer = new ResizeObserver(keepActiveVisible);
    observer.observe(list);
    return () => observer.disconnect();
  }, [tab, detail]);

  const title =
    detail === "approval"
      ? t("agentControl.panel.approvalTitle")
      : detail === "run"
        ? t("agentControl.panel.runTitle")
        : t("agentControl.panel.title");
  const subtitle = (
    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <span className="min-w-0 truncate">
        {board?.title ?? t("agentControl.title")}
      </span>
      <span
        data-testid="board-agents-status"
        data-paused={boardPaused ? "true" : "false"}
        className={cn(
          "inline-flex shrink-0 items-center gap-1 font-semibold",
          boardPaused
            ? "text-[color:var(--agent-tone-warning)]"
            : "text-[color:var(--agent-tone-success)]",
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "h-1.5 w-1.5 rounded-full",
            boardPaused
              ? "bg-[var(--agent-tone-warning)]"
              : "bg-[var(--agent-tone-success)]",
          )}
        />
        {t(
          boardPaused
            ? "agentControl.header.paused"
            : "agentControl.header.running",
        )}
      </span>
    </span>
  );

  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!mobilePanel || event.key !== "Tab" || event.defaultPrevented) return;
    const root = event.currentTarget;
    const focusables = Array.from(
      root.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter(
      (element) =>
        element.offsetParent !== null &&
        element.closest('[aria-hidden="true"]') === null,
    );
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement;
    const inside = active instanceof Node && root.contains(active);
    if (!inside) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const tabs: Array<{
    id: BoardAgentsTab;
    label: string;
    icon: typeof Inbox;
    testId: string;
  }> = [
    ...(role === "ADMIN"
      ? [
          {
            id: "inbox" as const,
            label: t(TAB_KEYS.inbox),
            icon: Inbox,
            testId: "agent-approvals-tab",
          },
        ]
      : []),
    {
      id: "live",
      label: t(TAB_KEYS.live),
      icon: Activity,
      testId: "agent-pause-tab",
    },
    {
      id: "runs",
      label: t(TAB_KEYS.runs),
      icon: History,
      testId: "agent-runs-tab",
    },
  ];

  return (
    <WorkspacePanel
      id="board-agents"
      title={title}
      subtitle={subtitle}
      icon={Bot}
      testId="agent-control-dialog"
      closeLabel={t("common.close")}
      flush
      fill
      onScrollRef={scrollRef}
      onBack={detail === null ? undefined : closeDetail}
      onEscape={
        detail === null
          ? undefined
          : () => {
              closeDetail();
              return true;
            }
      }
    >
      <AgentControlFooterContext.Provider value={footerHost}>
        <div
          className="agent-control-surface ac-panel flex h-full min-h-0 flex-1 flex-col"
          data-testid="board-agents-panel"
          data-tab={tab}
          onKeyDown={onPanelKeyDown}
        >
          {detail === null ? (
            <div className="ac-panel-tabs-row">
              <div
                ref={tabsRef}
                role="tablist"
                aria-label={t("agentControl.sections")}
                aria-orientation="horizontal"
                className="ac-panel-tabs"
                data-testid="board-agents-tabs"
              >
                {tabs.map(({ id, label, icon: Icon, testId }) => (
                  <button
                    key={id}
                    ref={tab === id ? activeTabRef : undefined}
                    type="button"
                    role="tab"
                    id={`board-agents-tab-${id}`}
                    aria-controls="board-agents-tabpanel"
                    aria-selected={tab === id}
                    tabIndex={tab === id ? 0 : -1}
                    data-testid={testId}
                    onClick={() => selectTab(id)}
                    onKeyDown={(event) => {
                      const current = tabs.findIndex((item) => item.id === tab);
                      const next =
                        event.key === "ArrowRight" || event.key === "ArrowDown"
                          ? (current + 1) % tabs.length
                          : event.key === "ArrowLeft" || event.key === "ArrowUp"
                            ? (current + tabs.length - 1) % tabs.length
                            : event.key === "Home"
                              ? 0
                              : event.key === "End"
                                ? tabs.length - 1
                                : -1;
                      if (next < 0) return;
                      event.preventDefault();
                      const nextTab = tabs[next]!;
                      selectTab(nextTab.id);
                      document
                        .getElementById(`board-agents-tab-${nextTab.id}`)
                        ?.focus();
                    }}
                    className={cn(
                      "ac-panel-tab flex min-h-11 items-center gap-2 rounded-[6px] border border-transparent px-2 text-left font-agent-surface text-ui-body font-[550] leading-[1.45] text-muted-foreground transition-colors hover:bg-hover hover:text-foreground min-[1025px]:min-h-[36px] max-md:min-h-11 max-md:gap-2 max-md:rounded-[5px]",
                      tab === id &&
                        "border-border bg-surface text-foreground shadow-[inset_2px_0_0_var(--primary)] hover:bg-surface",
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div
            id="board-agents-tabpanel"
            role="tabpanel"
            aria-labelledby={`board-agents-tab-${tab}`}
            className="ac-content flex min-h-0 flex-1 flex-col"
          >
            {tab === "inbox" && role === "ADMIN" ? (
              <ApprovalsPanel queueState={approvals} narrow />
            ) : tab === "live" ? (
              <PausePanel role={role} narrow />
            ) : (
              <RunsPanel role={role} narrow />
            )}
          </div>

          <div className="ac-panel-footer flex-none">
            <div
              ref={setFooterHost}
              data-testid="board-agents-footer-host"
              className="ac-panel-footer-dynamic"
            />
            {!footerActive ? (
              <div
                className="flex w-full items-center justify-between gap-2"
                data-testid="board-agents-footer"
              >
                {role === "ADMIN" ? (
                  <button
                    type="button"
                    className="ac-panel-footer-link"
                    data-testid="board-agents-policy"
                    onClick={openPolicy}
                  >
                    <span
                      data-testid="agent-open-policy"
                      className="inline-flex items-center gap-[6px]"
                    >
                      <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
                      {t("agentControl.shell.policy")}
                    </span>
                  </button>
                ) : (
                  <span />
                )}
                <button
                  type="button"
                  className="ac-panel-footer-link"
                  data-testid="board-agents-all"
                  onClick={openAllAgents}
                >
                  <span
                    data-testid="agent-control-all-agents"
                    className="inline-flex items-center gap-[6px]"
                  >
                    <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                    {t("agentControl.header.allAgents")}
                  </span>
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </AgentControlFooterContext.Provider>
    </WorkspacePanel>
  );
}
