import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  ArrowLeft,
  AtSign,
  Download,
  Eye,
  KanbanSquare,
  KeyRound,
  MailCheck,
  MailX,
  MessageSquare,
  Paperclip,
  Send,
  ShieldCheck,
  ShieldOff,
  Terminal,
  Trash2,
  Users,
} from "lucide-react";
import { ADMIN_DETAIL_LIMITS, stripMentionMarkup } from "@janosik/shared";
import type {
  AdminActivityRowDto,
  AdminCommandRowDto,
  AdminUserDetailDto,
  AdminUserDetailSection,
} from "@janosik/shared";
import { formatDate, useHour12, useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/components/Toast";
import { ApiError } from "@/api/client";
import { cn } from "@/lib/utils";
import { appPath } from "@/utils/app-path";
import { adminApi } from "./admin-client";
import { AdminCommentHistoryButton } from "./CommentHistoryDialog";
import { readReturnTo } from "./admin-navigation";
import { useAdminT } from "./admin-i18n";
import { useAdminAuth } from "./AdminAuthContext";
import { useAdminPages } from "./use-admin-pages";
import { AdminPageGuard } from "./AdminPageGuard";
import {
  ChangeUserEmailDialog,
  DeleteUserDialog,
  PromoteUserDialog,
  ResetUserPasswordDialog,
  SnapshotNotice,
} from "./dialogs";
import { exportUser, impersonateUser } from "./user-actions";
import {
  DateCell,
  EntityLink,
  IdCell,
  IdentityLink,
  RoleBadge,
  StatusBadge,
  TextCell,
} from "./cells";
import { RowActions, type EntityAction } from "./row-actions";
import {
  Badge,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  FilterTabs,
  ListWindowFooter,
  PageHeader,
  Panel,
  Table,
  Td,
  Th,
} from "./ui";
import { AdminDetailSkeleton } from "./skeletons";

/**
 * User detail (TASK-48) — the whole user graph a support agent needs:
 * profile, counters, memberships, cards the user created (derived from the
 * command log), comments, attachments, sessions, tokens and recent events.
 */

type TabKey =
  | "overview"
  | "memberships"
  | "cards"
  | "assignedCards"
  | "comments"
  | "attachments"
  | "sessions"
  | "tokens"
  | "commands"
  | "activity";

const cardHref = (id: string) => `/admin/cards/${id}`;
const boardHref = (id: string) => `/admin/boards/${id}`;
const userHref = (id: string) => `/admin/users/${id}`;

const TAB_KEYS: TabKey[] = [
  "overview",
  "memberships",
  "cards",
  "assignedCards",
  "comments",
  "attachments",
  "sessions",
  "tokens",
  "commands",
  "activity",
];

function isTabKey(value: string | null): value is TabKey {
  return value !== null && (TAB_KEYS as string[]).includes(value);
}

function StatCard({
  icon: Icon,
  label,
  value,
  testId,
}: {
  icon: typeof Users;
  label: string;
  value: number;
  testId: string;
}) {
  return (
    <Panel
      className="flex items-center gap-2.5 px-3 py-2.5"
      data-testid={testId}
    >
      <Icon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
      <div className="min-w-0">
        <p
          className="truncate text-ui-micro uppercase tracking-wide text-muted-foreground"
          title={label}
        >
          {label}
        </p>
        <p className="text-ui-body font-semibold tabular-nums">{value}</p>
      </div>
    </Panel>
  );
}

function OverviewRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 px-3 py-2">
      <dt className="shrink-0 text-ui-micro uppercase tracking-[0.08em] text-muted-foreground">
        {label}
      </dt>
      <dd className="min-w-0 max-w-full truncate text-right text-ui-label text-foreground">
        {children}
      </dd>
    </div>
  );
}

function SummaryTile({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border/70 bg-background/40 px-2.5 py-2">
      <p className="truncate text-ui-micro uppercase tracking-[0.08em] text-muted-foreground">
        {label}
      </p>
      <p className="tabular-nums text-ui-body font-semibold text-foreground">
        {value}
      </p>
    </div>
  );
}

/** Merge one refreshed tab without dropping the other tabs' windows. */
function mergeSection(
  previous: AdminUserDetailDto,
  page: AdminUserDetailDto,
  section: AdminUserDetailSection,
  append: boolean,
): AdminUserDetailDto {
  const next: AdminUserDetailDto = {
    ...previous,
    counters: page.counters,
    hidden: page.hidden,
    windows: { ...previous.windows, [section]: page.windows[section] },
  };
  switch (section) {
    case "memberships":
      return {
        ...next,
        memberships: append
          ? [...previous.memberships, ...page.memberships]
          : page.memberships,
      };
    case "cards":
      return {
        ...next,
        createdCards: append
          ? [...previous.createdCards, ...page.createdCards]
          : page.createdCards,
      };
    case "assignedCards":
      return {
        ...next,
        assignedCards: append
          ? [...previous.assignedCards, ...page.assignedCards]
          : page.assignedCards,
      };
    case "comments":
      return {
        ...next,
        comments: append
          ? [...previous.comments, ...page.comments]
          : page.comments,
      };
    case "attachments":
      return {
        ...next,
        attachments: append
          ? [...previous.attachments, ...page.attachments]
          : page.attachments,
      };
    case "sessions":
      return {
        ...next,
        sessions: append
          ? [...previous.sessions, ...page.sessions]
          : page.sessions,
      };
    case "tokens":
      return {
        ...next,
        tokens: append ? [...previous.tokens, ...page.tokens] : page.tokens,
      };
    case "commands":
      return {
        ...next,
        recentCommands: append
          ? [...previous.recentCommands, ...page.recentCommands]
          : page.recentCommands,
      };
    case "activity":
      return {
        ...next,
        recentActivity: append
          ? [...previous.recentActivity, ...page.recentActivity]
          : page.recentActivity,
      };
  }
}

export function UserDetailPage() {
  const { userId = "" } = useParams();
  const t = useAdminT();
  const toast = useToast();
  const { lang } = useI18n();
  const hour12 = useHour12();
  // Owner-only support actions: delete, password reset, promote, impersonate
  // and export all answer 403 to an OPERATOR, so the menu hides them.
  const isOwner = useAdminAuth().admin?.role === "OWNER";
  const [searchParams, setSearchParams] = useSearchParams();
  const backTo = readReturnTo(searchParams) ?? "/admin/users";
  const [detail, setDetail] = useState<AdminUserDetailDto | null>(null);
  const [error, setError] = useState<{
    status: number;
    requestId?: string;
  } | null>(null);
  const { user: extension } = useAdminPages();
  const requested = searchParams.get("tab");
  const tab =
    isTabKey(requested) || (extension && requested === extension.key)
      ? requested
      : "overview";

  const setTab = (next: TabKey | `x-${string}`) => {
    const params = new URLSearchParams(searchParams);
    params.set("tab", next);
    setSearchParams(params, { replace: true });
  };
  const [emailDialog, setEmailDialog] = useState(false);
  const [resetDialog, setResetDialog] = useState(false);
  const [deleteDialog, setDeleteDialog] = useState(false);
  const [promoteDialog, setPromoteDialog] = useState(false);
  const [pending, setPending] = useState<
    "disable" | "enable" | "revokeSessions" | "revokeTokens" | null
  >(null);

  const [reloadKey, setReloadKey] = useState(0);
  const [sectionLoading, setSectionLoading] =
    useState<AdminUserDetailSection | null>(null);

  const load = () => {
    setError(null);
    setReloadKey((key) => key + 1);
  };

  /**
   * Refresh one tab window. `Load more` appends; a filter change reloads the
   * tab from offset 0. The server owns the exact total, so the footer stays
   * honest even while another tab is being paged.
   */
  const loadSection = async (
    section: AdminUserDetailSection,
    params: {
      offset: number;
      limit?: number;
      includeDeleted?: boolean;
      append: boolean;
    },
  ) => {
    setSectionLoading(section);
    try {
      const page = await adminApi.userDetail(userId, {
        section,
        offset: params.offset,
        limit: params.limit ?? ADMIN_DETAIL_LIMITS.user,
        ...(params.includeDeleted ? { includeDeleted: true } : {}),
      });
      setDetail((previous) =>
        previous === null
          ? page
          : mergeSection(previous, page, section, params.append),
      );
    } catch {
      toast.error(t("admin.common.actionFailed"));
    } finally {
      setSectionLoading(null);
    }
  };

  useEffect(() => {
    let active = true;
    adminApi
      .userDetail(userId)
      .then((page) => {
        if (active) setDetail(page);
      })
      .catch((cause: unknown) => {
        if (active)
          setError(
            cause instanceof ApiError
              ? { status: cause.status, requestId: cause.requestId }
              : { status: 500 },
          );
      });
    return () => {
      active = false;
    };
  }, [userId, reloadKey]);

  if (error !== null) {
    return (
      <div className="p-4">
        <ErrorState
          onRetry={load}
          status={error.status}
          requestId={error.requestId}
        />
      </div>
    );
  }
  if (detail === null) {
    return <AdminDetailSkeleton variant="user" />;
  }

  const { user, counters } = detail;
  const reload = load;

  const run = async (label: string, action: () => Promise<unknown>) => {
    try {
      await action();
      toast.success(label);
      reload();
    } catch (cause) {
      const message = t(
        cause instanceof ApiError && cause.status === 403
          ? "admin.common.forbidden"
          : "admin.common.actionFailed",
      );
      toast.error(message);
    }
  };

  const pendingConfirm = () => {
    if (pending === null) return { title: "", body: "", label: "" };
    if (pending === "disable") {
      return {
        title: t("admin.users.confirm.disable.title", { email: user.email }),
        body: t("admin.users.confirm.disable.body"),
        label: t("admin.users.action.disable"),
      };
    }
    if (pending === "enable") {
      return {
        title: t("admin.users.confirm.enable.title", { email: user.email }),
        body: t("admin.users.confirm.enable.body"),
        label: t("admin.users.action.enable"),
      };
    }
    if (pending === "revokeSessions") {
      return {
        title: t("admin.users.confirm.sessions.title", { email: user.email }),
        body: t("admin.users.confirm.sessions.body"),
        label: t("admin.users.action.revokeSessions"),
      };
    }
    return {
      title: t("admin.users.confirm.tokens.title", { email: user.email }),
      body: t("admin.users.confirm.tokens.body"),
      label: t("admin.users.action.revokeTokens"),
    };
  };

  const confirmPending = () => {
    const action = pending;
    setPending(null);
    if (action === "disable" || action === "enable") {
      const disabled = action === "disable";
      void run(
        disabled
          ? t("admin.users.action.disable")
          : t("admin.users.action.enable"),
        () => adminApi.updateUser(user.id, { disabled }),
      );
    } else if (action === "revokeSessions") {
      void run(t("admin.users.action.revokeSessions"), () =>
        adminApi.revokeUserSessions(user.id),
      );
    } else if (action === "revokeTokens") {
      void run(t("admin.users.action.revokeTokens"), () =>
        adminApi.revokeUserTokens(user.id),
      );
    }
  };

  const tabs: Array<{
    key: TabKey | `x-${string}`;
    label: string;
    count?: number;
  }> = [
    {
      key: "overview",
      label: t("admin.userDetail.tab.overview"),
    },
    {
      key: "memberships",
      label: t("admin.userDetail.tab.memberships"),
      count: detail.windows.memberships.total,
    },
    {
      key: "cards",
      label: t("admin.userDetail.tab.cards"),
      count: detail.windows.cards.total,
    },
    {
      key: "assignedCards",
      label: t("admin.userDetail.tab.assignedCards"),
      count: detail.windows.assignedCards.total,
    },
    {
      key: "comments",
      label: t("admin.userDetail.tab.comments"),
      count: detail.windows.comments.total,
    },
    {
      key: "attachments",
      label: t("admin.userDetail.tab.attachments"),
      count: detail.windows.attachments.total,
    },
    {
      key: "sessions",
      label: t("admin.userDetail.tab.sessions"),
      count: detail.windows.sessions.total,
    },
    {
      key: "tokens",
      label: t("admin.userDetail.tab.tokens"),
      count: detail.windows.tokens.total,
    },
    {
      key: "commands",
      label: t("admin.userDetail.tab.commands"),
      count: detail.windows.commands.total,
    },
    {
      key: "activity",
      label: t("admin.userDetail.tab.activity"),
      count: detail.windows.activity.total,
    },
  ];
  if (extension) tabs.push({ key: extension.key, label: extension.label });

  const footer = (section: AdminUserDetailSection, shown: number) => {
    const window = detail.windows[section];
    return (
      <ListWindowFooter
        shown={shown}
        total={window.total}
        hasMore={window.hasMore}
        loading={sectionLoading === section}
        onLoadMore={() =>
          void loadSection(section, {
            offset: window.offset + window.limit,
            includeDeleted: window.includeDeleted,
            append: true,
          })
        }
        testId={`admin-user-${section}`}
      />
    );
  };

  /**
   * Reload one tab after a per-row write. The mutated row may now be
   * soft-deleted/revoked, so include inactive rows to keep it visible with
   * its new state instead of silently dropping it from the live window.
   * Refresh the whole already-loaded range from offset 0 rather than only the
   * current page: otherwise a write after `Load more` would discard the rows
   * above it and shift the footer to a bogus window.
   */
  const reloadSection = (section: "comments" | "sessions" | "tokens") => {
    const window = detail.windows[section];
    const loaded =
      section === "comments"
        ? detail.comments.length
        : section === "sessions"
          ? detail.sessions.length
          : detail.tokens.length;
    void loadSection(section, {
      offset: 0,
      // Rows already loaded plus the previously hidden ones: a row that was
      // visible before the write must stay inside the refreshed range. After
      // the first write the window already includes hidden rows, so adding
      // them again would inflate the range on every action.
      limit: Math.min(
        Math.max(
          loaded + (window.includeDeleted ? 0 : detail.hidden[section]),
          ADMIN_DETAIL_LIMITS.user,
        ),
        ADMIN_DETAIL_LIMITS.max,
      ),
      includeDeleted: true,
      append: false,
    });
  };

  const moderationFilter = (
    section: "comments" | "attachments" | "sessions" | "tokens",
  ) => {
    const window = detail.windows[section];
    const hidden = detail.hidden[section];
    if (hidden === 0 && !window.includeDeleted) return null;
    const liveLabel =
      section === "sessions" || section === "tokens"
        ? t("admin.common.active")
        : t("admin.common.live");
    const allLabel =
      section === "sessions"
        ? t("admin.common.showInactive")
        : section === "tokens"
          ? t("admin.common.showRevoked")
          : t("admin.common.showDeleted");
    return (
      <div
        className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2"
        data-testid={`admin-user-filter-${section}`}
      >
        <FilterTabs<"live" | "all">
          value={window.includeDeleted ? "all" : "live"}
          options={[
            { value: "live", label: liveLabel },
            {
              value: "all",
              label: `${allLabel} (${hidden})`,
            },
          ]}
          onChange={(value) =>
            void loadSection(section, {
              offset: 0,
              includeDeleted: value === "all",
              append: false,
            })
          }
        />
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
      <div className="flex items-center gap-2">
        <Button
          size="icon"
          variant="ghost"
          className="h-7 w-7 max-lg:h-11 max-lg:w-11"
          asChild
        >
          <Link to={backTo} aria-label={t("admin.common.back")}>
            <ArrowLeft className="h-4 w-4" aria-hidden />
          </Link>
        </Button>
        <PageHeader
          title={user.displayName ?? user.email}
          subtitle={user.email}
          actions={
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="sm"
                  variant="outline"
                  className="max-lg:min-h-11"
                  data-testid="admin-user-detail-actions"
                >
                  {t("admin.common.actions")}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {user.disabledAt === null ? (
                  <DropdownMenuItem
                    className="text-(--agent-tone-danger) focus:text-(--agent-tone-danger)"
                    onSelect={() => setPending("disable")}
                  >
                    <ShieldOff className="h-3.5 w-3.5" aria-hidden />
                    {t("admin.users.action.disable")}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem onSelect={() => setPending("enable")}>
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
                    {t("admin.users.action.enable")}
                  </DropdownMenuItem>
                )}
                {isOwner ? (
                  <DropdownMenuItem
                    onSelect={() => setEmailDialog(true)}
                    data-testid="admin-user-change-email"
                  >
                    <AtSign className="h-3.5 w-3.5" aria-hidden />
                    {t("admin.users.action.changeEmail")}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem
                  className="text-(--agent-tone-danger) focus:text-(--agent-tone-danger)"
                  onSelect={() => setPending("revokeSessions")}
                >
                  {t("admin.users.action.revokeSessions")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="text-(--agent-tone-danger) focus:text-(--agent-tone-danger)"
                  onSelect={() => setPending("revokeTokens")}
                >
                  {t("admin.users.action.revokeTokens")}
                </DropdownMenuItem>
                {isOwner ? (
                  user.emailVerifiedAt === null ? (
                    <DropdownMenuItem
                      data-testid="admin-user-verify"
                      onSelect={() =>
                        void run(t("admin.userDetail.action.verify"), () =>
                          adminApi
                            .updateUser(user.id, { emailVerified: true })
                            .then(() => undefined),
                        )
                      }
                    >
                      <MailCheck className="h-3.5 w-3.5" aria-hidden />
                      {t("admin.userDetail.action.verify")}
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem
                      data-testid="admin-user-unverify"
                      onSelect={() =>
                        void run(t("admin.userDetail.action.unverify"), () =>
                          adminApi
                            .updateUser(user.id, { emailVerified: false })
                            .then(() => undefined),
                        )
                      }
                    >
                      <MailX className="h-3.5 w-3.5" aria-hidden />
                      {t("admin.userDetail.action.unverify")}
                    </DropdownMenuItem>
                  )
                ) : null}
                <DropdownMenuItem
                  data-testid="admin-user-resend"
                  onSelect={() =>
                    void run(t("admin.userDetail.action.resend"), () =>
                      adminApi.resendUserVerification(user.id),
                    )
                  }
                >
                  <Send className="h-3.5 w-3.5" aria-hidden />
                  {t("admin.userDetail.action.resend")}
                </DropdownMenuItem>
                {isOwner ? (
                  <>
                    <DropdownMenuItem
                      data-testid="admin-user-reset-password"
                      onSelect={() => setResetDialog(true)}
                    >
                      <KeyRound className="h-3.5 w-3.5" aria-hidden />
                      {t("admin.userDetail.action.resetPassword")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="text-(--chip-warning) focus:text-(--chip-warning)"
                      data-testid="admin-user-promote"
                      onSelect={() => setPromoteDialog(true)}
                    >
                      <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
                      {t("admin.userDetail.action.promote")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      data-testid="admin-user-impersonate"
                      onSelect={() =>
                        void run(t("admin.userDetail.action.impersonate"), () =>
                          impersonateUser(user.id),
                        )
                      }
                    >
                      <Eye className="h-3.5 w-3.5" aria-hidden />
                      {t("admin.userDetail.action.impersonate")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      data-testid="admin-user-export"
                      onSelect={() =>
                        void run(t("admin.userDetail.action.export"), () =>
                          exportUser(user.id),
                        )
                      }
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden />
                      {t("admin.userDetail.action.export")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="text-(--agent-tone-danger) focus:text-(--agent-tone-danger)"
                      data-testid="admin-user-delete"
                      onSelect={() => setDeleteDialog(true)}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      {t("admin.userDetail.action.deleteUser")}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          }
        />
      </div>

      <ChangeUserEmailDialog
        user={emailDialog ? { id: user.id, email: user.email } : null}
        onClose={() => setEmailDialog(false)}
        onDone={reload}
        returnFocus={() =>
          document
            .querySelector<HTMLElement>(
              '[data-testid="admin-user-detail-actions"]',
            )
            ?.focus()
        }
      />

      <ResetUserPasswordDialog
        user={resetDialog ? { id: user.id, email: user.email } : null}
        onClose={() => setResetDialog(false)}
      />

      <DeleteUserDialog
        user={deleteDialog ? { id: user.id, email: user.email } : null}
        onClose={() => setDeleteDialog(false)}
        onDone={() => {
          window.location.assign(appPath("/admin/users"));
        }}
        returnFocus={() =>
          document
            .querySelector<HTMLElement>(
              '[data-testid="admin-user-detail-actions"]',
            )
            ?.focus()
        }
      />

      <PromoteUserDialog
        user={promoteDialog ? { id: user.id, email: user.email } : null}
        onClose={() => setPromoteDialog(false)}
        onDone={reload}
      />

      <ConfirmDialog
        open={pending !== null}
        title={pendingConfirm().title}
        body={pendingConfirm().body}
        confirmLabel={pendingConfirm().label}
        onConfirm={confirmPending}
        onClose={() => setPending(null)}
      />

      <div className="flex flex-wrap items-center gap-2">
        <IdCell id={user.id} />
        {user.disabledAt === null ? (
          <Badge variant="success">{t("admin.users.status.active")}</Badge>
        ) : (
          <Badge variant="danger">{t("admin.users.status.disabled")}</Badge>
        )}
        <span className="text-ui-meta text-muted-foreground">
          {t("admin.userDetail.createdAt")}{" "}
          {formatDate(user.createdAt, lang, hour12)}
        </span>
        {user.disabledAt !== null ? (
          <span className="text-ui-meta text-(--agent-tone-danger)">
            {t("admin.userDetail.disabledAt")}{" "}
            {formatDate(user.disabledAt, lang, hour12)}
          </span>
        ) : null}
        {user.emailVerifiedAt === null ? (
          <Badge variant="warning" data-testid="admin-user-verified-badge">
            {t("admin.userDetail.unverified")}
          </Badge>
        ) : (
          <Badge variant="success" data-testid="admin-user-verified-badge">
            {t("admin.userDetail.verifiedAt", {
              date: formatDate(user.emailVerifiedAt, lang, hour12),
            })}
          </Badge>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
        <StatCard
          icon={KanbanSquare}
          label={t("admin.userDetail.stat.boards")}
          value={counters.boards}
          testId="admin-user-counter-boards"
        />
        <StatCard
          icon={KanbanSquare}
          label={t("admin.userDetail.stat.cardsCreated")}
          value={counters.cardsCreated}
          testId="admin-user-counter-cardsCreated"
        />
        <StatCard
          icon={Users}
          label={t("admin.userDetail.stat.cardsAssigned")}
          value={counters.cardsAssigned}
          testId="admin-user-counter-cardsAssigned"
        />
        <StatCard
          icon={MessageSquare}
          label={t("admin.userDetail.stat.comments")}
          value={counters.comments}
          testId="admin-user-counter-comments"
        />
        <StatCard
          icon={Paperclip}
          label={t("admin.userDetail.stat.attachments")}
          value={counters.attachments}
          testId="admin-user-counter-attachments"
        />
        <StatCard
          icon={Users}
          label={t("admin.userDetail.stat.sessions")}
          value={counters.sessions}
          testId="admin-user-counter-sessions"
        />
        <StatCard
          icon={KeyRound}
          label={t("admin.userDetail.stat.tokens")}
          value={counters.tokens}
          testId="admin-user-counter-tokens"
        />
        <StatCard
          icon={Terminal}
          label={t("admin.userDetail.stat.commands")}
          value={counters.commands}
          testId="admin-user-counter-commands"
        />
      </div>

      <div
        role="tablist"
        aria-label={t("admin.userDetail.tabs")}
        className="flex flex-wrap items-center gap-1.5"
      >
        {tabs.map((entry) => (
          <button
            key={entry.key}
            type="button"
            role="tab"
            id={`admin-user-tab-${entry.key}`}
            aria-selected={tab === entry.key}
            aria-controls="admin-user-tabpanel"
            data-testid={`admin-user-tab-${entry.key}`}
            onClick={() => setTab(entry.key)}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-ui-label font-medium transition-colors max-lg:h-11",
              tab === entry.key
                ? "border-primary/30 bg-primary/15 text-foreground"
                : "border-border bg-card/60 text-muted-foreground hover:bg-hover hover:text-foreground",
            )}
          >
            {entry.label}
            {entry.count === undefined ? null : (
              <span className="tabular-nums text-ui-micro text-muted-foreground">
                {entry.count}
              </span>
            )}
          </button>
        ))}
      </div>

      <Panel
        className="min-h-0 flex-1"
        role="tabpanel"
        id="admin-user-tabpanel"
        aria-labelledby={`admin-user-tab-${tab}`}
      >
        {extension && tab === extension.key ? (
          <AdminPageGuard key={extension.props.role}>
            <extension.Page {...extension.props} userId={user.id} />
          </AdminPageGuard>
        ) : null}
        {tab === "overview" ? (
          <div className="grid gap-3 p-4 lg:grid-cols-2">
            <section className="min-w-0 space-y-2">
              <h2 className="text-ui-micro font-medium uppercase tracking-[0.14em] text-muted-foreground">
                {t("admin.userDetail.overview.account")}
              </h2>
              <dl className="min-w-0 divide-y divide-border/60 rounded-lg border border-border/70 bg-background/40 text-ui-label">
                <OverviewRow label={t("admin.common.id")}>
                  <IdCell id={user.id} />
                </OverviewRow>
                <OverviewRow label={t("admin.users.column.email")}>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="min-w-0 truncate">{user.email}</span>
                  </span>
                </OverviewRow>
                <OverviewRow label={t("admin.users.column.name")}>
                  {user.displayName ?? "—"}
                </OverviewRow>
                <OverviewRow label={t("admin.users.column.created")}>
                  {formatDate(user.createdAt, lang, hour12)}
                </OverviewRow>
                <OverviewRow label={t("admin.userDetail.verified")}>
                  {user.emailVerifiedAt === null ? (
                    <Badge variant="warning">
                      {t("admin.userDetail.unverified")}
                    </Badge>
                  ) : (
                    <Badge variant="success">
                      {t("admin.userDetail.verified")}
                    </Badge>
                  )}
                </OverviewRow>
              </dl>
            </section>

            <section className="min-w-0 space-y-2">
              <h2 className="text-ui-micro font-medium uppercase tracking-[0.14em] text-muted-foreground">
                {t("admin.userDetail.overview.access")}
              </h2>
              <div className="grid grid-cols-3 gap-2">
                <SummaryTile
                  label={t("admin.userDetail.stat.boards")}
                  value={detail.counters.boards}
                />
                <SummaryTile
                  label={t("admin.userDetail.stat.sessions")}
                  value={detail.counters.sessions}
                />
                <SummaryTile
                  label={t("admin.userDetail.stat.tokens")}
                  value={detail.counters.tokens}
                />
              </div>
              <h2 className="pt-2 text-ui-micro font-medium uppercase tracking-[0.14em] text-muted-foreground">
                {t("admin.userDetail.overview.danger")}
              </h2>
              <div className="rounded-lg border border-danger/25 bg-danger/5 px-3 py-2.5 text-ui-meta leading-5 text-muted-foreground">
                <p>
                  {t("admin.userDetail.overview.dangerHint")} <SnapshotNotice />
                </p>
                {isOwner ? (
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-2 border-danger/40 text-(--agent-tone-danger) hover:bg-danger/10"
                    onClick={() => setDeleteDialog(true)}
                  >
                    {t("admin.userDetail.action.deleteUser")}
                  </Button>
                ) : (
                  <p className="mt-1 text-ui-meta leading-5">
                    {t("admin.userDetail.overview.ownerOnly")}
                  </p>
                )}
              </div>
            </section>

            <section className="space-y-2 lg:col-span-2">
              <h2 className="text-ui-micro font-medium uppercase tracking-[0.14em] text-muted-foreground">
                {t("admin.userDetail.overview.recent")}
              </h2>
              {detail.recentActivity.length === 0 ? (
                <p className="text-ui-meta text-muted-foreground">
                  {t("admin.userDetail.overview.recentEmpty")}
                </p>
              ) : (
                <ul className="divide-y divide-border/60 rounded-lg border border-border/70">
                  {detail.recentActivity.slice(0, 6).map((entry) => (
                    <li
                      key={entry.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-ui-meta"
                    >
                      <span className="inline-flex items-center gap-2">
                        <span className="rounded border border-border bg-hover/40 px-1.5 py-0.5 font-mono text-ui-micro text-muted-foreground">
                          {entry.type}
                        </span>
                        <EntityLink to={boardHref(entry.boardId)}>
                          {entry.boardTitle}
                        </EntityLink>
                      </span>
                      <time className="tabular-nums text-muted-foreground">
                        {formatDate(entry.createdAt, lang, hour12)}
                      </time>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        ) : null}

        {tab === "memberships" ? (
          <>
            <p className="px-3 pt-2 text-ui-meta leading-5 text-muted-foreground">
              {t("admin.userDetail.membershipsNote")}
            </p>
            <Table maxHeight="40rem">
              <thead>
                <tr>
                  <Th>{t("admin.userDetail.col.board")}</Th>
                  <Th>{t("admin.userDetail.col.role")}</Th>
                  <Th>{t("admin.userDetail.col.accepted")}</Th>
                  <Th>{t("admin.userDetail.col.expires")}</Th>
                  <Th>{t("admin.userDetail.col.invitedBy")}</Th>
                  <Th>{t("admin.userDetail.col.created")}</Th>
                </tr>
              </thead>
              <tbody>
                {detail.memberships.map((membership) => (
                  <tr key={membership.id}>
                    <Td label={t("admin.userDetail.col.board")}>
                      <EntityLink to={boardHref(membership.boardId)}>
                        {membership.boardTitle}
                      </EntityLink>
                      {membership.boardDeletedAt !== null ? (
                        <Badge variant="danger">
                          {t("admin.status.deleted")}
                        </Badge>
                      ) : null}
                    </Td>
                    <Td label={t("admin.userDetail.col.role")}>
                      <RoleBadge role={membership.role} />
                    </Td>
                    <Td label={t("admin.userDetail.col.accepted")}>
                      {membership.acceptedAt === null ? (
                        <Badge variant="warning">
                          {t("admin.status.pending")}
                        </Badge>
                      ) : (
                        <DateCell value={membership.acceptedAt} />
                      )}
                    </Td>
                    <Td label={t("admin.userDetail.col.expires")}>
                      <DateCell value={membership.expiresAt} />
                    </Td>
                    <Td label={t("admin.userDetail.col.invitedBy")}>
                      <IdentityLink
                        id={membership.invitedById}
                        label={membership.invitedByEmail}
                        href={userHref}
                        testId={`admin-user-invited-by-${membership.id}`}
                      />
                    </Td>
                    <Td label={t("admin.userDetail.col.created")}>
                      <DateCell value={membership.createdAt} />
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
            {detail.windows.memberships.total > 0
              ? footer("memberships", detail.memberships.length)
              : null}
          </>
        ) : null}

        {tab === "cards" ? (
          detail.createdCards.length === 0 &&
          detail.windows.cards.total === 0 ? (
            <EmptyState message={t("admin.userDetail.noCards")} />
          ) : (
            <>
              <p className="px-3 pt-2 text-ui-meta leading-5 text-muted-foreground">
                {t("admin.userDetail.cardsDerived")}
              </p>
              <Table maxHeight="40rem">
                <thead>
                  <tr>
                    <Th>{t("admin.cards.column.title")}</Th>
                    <Th>{t("admin.cards.column.board")}</Th>
                    <Th>{t("admin.cards.column.columnRef")}</Th>
                    <Th>{t("admin.cards.column.updated")}</Th>
                    <Th>{t("admin.cards.column.status")}</Th>
                  </tr>
                </thead>
                <tbody>
                  {detail.createdCards.map((card) => (
                    <tr key={card.id}>
                      <Td label={t("admin.cards.column.title")}>
                        <EntityLink to={cardHref(card.id)}>
                          {card.title}
                        </EntityLink>
                      </Td>
                      <Td label={t("admin.cards.column.board")}>
                        <EntityLink to={boardHref(card.boardId)}>
                          {card.boardTitle}
                        </EntityLink>
                      </Td>
                      <Td label={t("admin.cards.column.columnRef")}>
                        <TextCell value={card.columnTitle} maxWidth="10rem" />
                      </Td>
                      <Td label={t("admin.cards.column.updated")}>
                        <DateCell value={card.updatedAt} />
                      </Td>
                      <Td label={t("admin.cards.column.status")}>
                        <StatusBadge
                          deletedAt={card.deletedAt}
                          archivedAt={card.archivedAt}
                          labels={{
                            active: t("admin.status.active"),
                            archived: t("admin.status.archived"),
                            deleted: t("admin.status.deleted"),
                          }}
                        />
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              {footer("cards", detail.createdCards.length)}
            </>
          )
        ) : null}

        {tab === "assignedCards" ? (
          detail.assignedCards.length === 0 &&
          detail.windows.assignedCards.total === 0 ? (
            <EmptyState message={t("admin.userDetail.noAssignedCards")} />
          ) : (
            <>
              <Table maxHeight="40rem">
                <thead>
                  <tr>
                    <Th>{t("admin.cards.column.title")}</Th>
                    <Th>{t("admin.cards.column.board")}</Th>
                    <Th>{t("admin.cards.column.columnRef")}</Th>
                    <Th>{t("admin.cards.column.updated")}</Th>
                    <Th>{t("admin.cards.column.status")}</Th>
                  </tr>
                </thead>
                <tbody>
                  {detail.assignedCards.map((card) => (
                    <tr key={card.id}>
                      <Td label={t("admin.cards.column.title")}>
                        <EntityLink to={cardHref(card.id)}>
                          {card.title}
                        </EntityLink>
                      </Td>
                      <Td label={t("admin.cards.column.board")}>
                        <EntityLink to={boardHref(card.boardId)}>
                          {card.boardTitle}
                        </EntityLink>
                      </Td>
                      <Td label={t("admin.cards.column.columnRef")}>
                        <TextCell value={card.columnTitle} maxWidth="10rem" />
                      </Td>
                      <Td label={t("admin.cards.column.updated")}>
                        <DateCell value={card.updatedAt} />
                      </Td>
                      <Td label={t("admin.cards.column.status")}>
                        <StatusBadge
                          deletedAt={card.deletedAt}
                          archivedAt={card.archivedAt}
                          labels={{
                            active: t("admin.status.active"),
                            archived: t("admin.status.archived"),
                            deleted: t("admin.status.deleted"),
                          }}
                        />
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              {footer("assignedCards", detail.assignedCards.length)}
            </>
          )
        ) : null}

        {tab === "comments" ? (
          <>
            {moderationFilter("comments")}
            {detail.comments.length === 0 ? (
              <EmptyState />
            ) : (
              <Table maxHeight="40rem">
                <thead>
                  <tr>
                    <Th>{t("admin.comments.column.text")}</Th>
                    <Th>{t("admin.comments.column.card")}</Th>
                    <Th>{t("admin.comments.column.created")}</Th>
                    <Th>{t("admin.comments.column.status")}</Th>
                    <Th className="w-10 text-right">
                      <span className="sr-only">
                        {t("admin.common.actions")}
                      </span>
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {detail.comments.map((comment) => (
                    <tr key={comment.id}>
                      <Td
                        label={t("admin.comments.column.text")}
                        className="max-w-[26rem] break-words [overflow-wrap:anywhere]"
                      >
                        <div className="flex min-w-0 max-w-full flex-col items-start gap-1">
                          <div className="w-full min-w-0 whitespace-normal break-words [overflow-wrap:anywhere]">
                            {stripMentionMarkup(comment.text)}
                          </div>
                          <AdminCommentHistoryButton comment={comment} />
                        </div>
                      </Td>
                      <Td label={t("admin.comments.column.card")}>
                        <EntityLink to={cardHref(comment.cardId)}>
                          {comment.cardTitle}
                        </EntityLink>
                      </Td>
                      <Td label={t("admin.comments.column.created")}>
                        <DateCell value={comment.createdAt} />
                      </Td>
                      <Td label={t("admin.comments.column.status")}>
                        {comment.deletedAt !== null ? (
                          <Badge variant="danger">
                            {t("admin.status.deleted")}
                          </Badge>
                        ) : (
                          <Badge variant="success">
                            {t("admin.status.active")}
                          </Badge>
                        )}
                      </Td>
                      <Td label="" className="text-right">
                        <RowActions
                          testId={`admin-user-comment-actions-${comment.id}`}
                          actions={
                            comment.deletedAt === null
                              ? [
                                  {
                                    label: t("admin.comments.action.delete"),
                                    destructive: true,
                                    confirmTitle: t(
                                      "admin.comments.confirm.title",
                                    ),
                                    confirmBody: t(
                                      "admin.comments.confirm.body",
                                    ),
                                    run: () =>
                                      adminApi.deleteComment(comment.id),
                                  } satisfies EntityAction,
                                ]
                              : []
                          }
                          reload={() => reloadSection("comments")}
                        />
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
            {detail.windows.comments.total + detail.hidden.comments > 0
              ? footer("comments", detail.comments.length)
              : null}
          </>
        ) : null}

        {tab === "attachments" ? (
          <>
            {moderationFilter("attachments")}
            {detail.attachments.length === 0 ? (
              <EmptyState />
            ) : (
              <Table maxHeight="40rem">
                <thead>
                  <tr>
                    <Th>{t("admin.attachments.column.file")}</Th>
                    <Th>{t("admin.attachments.column.card")}</Th>
                    <Th>{t("admin.attachments.column.size")}</Th>
                    <Th>{t("admin.attachments.column.created")}</Th>
                    <Th>{t("admin.attachments.column.status")}</Th>
                  </tr>
                </thead>
                <tbody>
                  {detail.attachments.map((file) => (
                    <tr key={file.id}>
                      <Td label={t("admin.attachments.column.file")}>
                        <TextCell value={file.fileName} maxWidth="16rem" />
                      </Td>
                      <Td label={t("admin.attachments.column.card")}>
                        <EntityLink to={cardHref(file.cardId)}>
                          {file.cardTitle}
                        </EntityLink>
                      </Td>
                      <Td label={t("admin.attachments.column.size")}>
                        <span className="tabular-nums">{file.sizeBytes}</span>
                      </Td>
                      <Td label={t("admin.attachments.column.created")}>
                        <DateCell value={file.createdAt} />
                      </Td>
                      <Td label={t("admin.attachments.column.status")}>
                        {file.deletedAt !== null ? (
                          <Badge variant="danger">
                            {t("admin.status.deleted")}
                          </Badge>
                        ) : (
                          <Badge variant="success">
                            {t("admin.status.active")}
                          </Badge>
                        )}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
            {detail.windows.attachments.total + detail.hidden.attachments > 0
              ? footer("attachments", detail.attachments.length)
              : null}
          </>
        ) : null}

        {tab === "sessions" ? (
          <>
            {moderationFilter("sessions")}
            {detail.sessions.length === 0 ? (
              <EmptyState />
            ) : (
              <Table maxHeight="40rem">
                <thead>
                  <tr>
                    <Th>{t("admin.sessions.column.created")}</Th>
                    <Th>{t("admin.sessions.column.expires")}</Th>
                    <Th>{t("admin.sessions.column.id")}</Th>
                    <Th>{t("admin.common.status")}</Th>
                    <Th className="w-10 text-right">
                      <span className="sr-only">
                        {t("admin.common.actions")}
                      </span>
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {detail.sessions.map((session) => {
                    const expired = session.expiresAt <= Date.now();
                    return (
                      <tr key={session.id}>
                        <Td label={t("admin.sessions.column.created")}>
                          <DateCell value={session.createdAt} />
                        </Td>
                        <Td label={t("admin.sessions.column.expires")}>
                          <DateCell value={session.expiresAt} />
                        </Td>
                        <Td label={t("admin.sessions.column.id")}>
                          <IdCell id={session.id} />
                        </Td>
                        <Td label={t("admin.common.status")}>
                          {session.revokedAt !== null ? (
                            <Badge variant="danger">
                              {t("admin.status.revoked")}
                            </Badge>
                          ) : expired ? (
                            <Badge variant="warning">
                              {t("admin.status.expired")}
                            </Badge>
                          ) : (
                            <Badge variant="success">
                              {t("admin.status.active")}
                            </Badge>
                          )}
                        </Td>
                        <Td className="text-right">
                          <RowActions
                            testId={`admin-user-session-actions-${session.id}`}
                            actions={
                              session.revokedAt === null && !expired
                                ? [
                                    {
                                      label: t("admin.sessions.action.revoke"),
                                      destructive: true,
                                      confirmTitle: t(
                                        "admin.sessions.confirm.title",
                                        { email: session.userEmail },
                                      ),
                                      confirmBody: t(
                                        "admin.sessions.confirm.body",
                                      ),
                                      run: () =>
                                        adminApi.revokeSession(session.id),
                                    } satisfies EntityAction,
                                  ]
                                : []
                            }
                            reload={() => reloadSection("sessions")}
                          />
                        </Td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            )}
            {detail.windows.sessions.total + detail.hidden.sessions > 0
              ? footer("sessions", detail.sessions.length)
              : null}
          </>
        ) : null}

        {tab === "tokens" ? (
          <>
            {moderationFilter("tokens")}
            {detail.tokens.length === 0 ? (
              <EmptyState />
            ) : (
              <Table maxHeight="40rem">
                <thead>
                  <tr>
                    <Th>{t("admin.tokens.column.name")}</Th>
                    <Th>{t("admin.tokens.column.created")}</Th>
                    <Th>{t("admin.tokens.column.lastUsed")}</Th>
                    <Th>{t("admin.tokens.column.expires")}</Th>
                    <Th>{t("admin.tokens.column.status")}</Th>
                    <Th className="w-10 text-right">
                      <span className="sr-only">
                        {t("admin.common.actions")}
                      </span>
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {detail.tokens.map((token) => (
                    <tr key={token.id}>
                      <Td label={t("admin.tokens.column.name")}>
                        <TextCell value={token.name} maxWidth="12rem" />
                      </Td>
                      <Td label={t("admin.tokens.column.created")}>
                        <DateCell value={token.createdAt} />
                      </Td>
                      <Td label={t("admin.tokens.column.lastUsed")}>
                        <DateCell value={token.lastUsedAt} />
                      </Td>
                      <Td label={t("admin.tokens.column.expires")}>
                        <DateCell value={token.expiresAt} />
                      </Td>
                      <Td label={t("admin.tokens.column.status")}>
                        <StatusBadge
                          deletedAt={token.revokedAt}
                          labels={{
                            active: t("admin.status.active"),
                            deleted: t("admin.status.revoked"),
                          }}
                        />
                      </Td>
                      <Td className="text-right">
                        <RowActions
                          testId={`admin-user-token-actions-${token.id}`}
                          actions={
                            token.revokedAt === null
                              ? [
                                  {
                                    label: t("admin.tokens.action.revoke"),
                                    destructive: true,
                                    confirmTitle: t(
                                      "admin.tokens.confirm.title",
                                      { name: token.name },
                                    ),
                                    confirmBody: t("admin.tokens.confirm.body"),
                                    run: () => adminApi.revokeToken(token.id),
                                  } satisfies EntityAction,
                                ]
                              : []
                          }
                          reload={() => reloadSection("tokens")}
                        />
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
            {detail.windows.tokens.total + detail.hidden.tokens > 0
              ? footer("tokens", detail.tokens.length)
              : null}
          </>
        ) : null}

        {tab === "commands" ? (
          detail.recentCommands.length === 0 &&
          detail.windows.commands.total === 0 ? (
            <EmptyState />
          ) : (
            <>
              <Table maxHeight="40rem">
                <thead>
                  <tr>
                    <Th>{t("admin.commands.column.type")}</Th>
                    <Th>{t("admin.commands.column.board")}</Th>
                    <Th>{t("admin.commands.column.seq")}</Th>
                    <Th>{t("admin.commands.column.created")}</Th>
                  </tr>
                </thead>
                <tbody>
                  {detail.recentCommands.map((command: AdminCommandRowDto) => (
                    <tr key={command.id}>
                      <Td label={t("admin.commands.column.type")}>
                        <span className="rounded border border-border bg-hover/40 px-1.5 py-0.5 font-mono text-ui-meta text-muted-foreground">
                          {command.type}
                        </span>
                      </Td>
                      <Td label={t("admin.commands.column.board")}>
                        <EntityLink to={boardHref(command.boardId)}>
                          {command.boardTitle}
                        </EntityLink>
                      </Td>
                      <Td label={t("admin.commands.column.seq")}>
                        <span className="tabular-nums">{command.seq}</span>
                      </Td>
                      <Td label={t("admin.commands.column.created")}>
                        <DateCell value={command.createdAt} />
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              {footer("commands", detail.recentCommands.length)}
            </>
          )
        ) : null}

        {tab === "activity" ? (
          detail.recentActivity.length === 0 &&
          detail.windows.activity.total === 0 ? (
            <EmptyState />
          ) : (
            <>
              <Table maxHeight="40rem">
                <thead>
                  <tr>
                    <Th>{t("admin.activity.column.type")}</Th>
                    <Th>{t("admin.activity.column.board")}</Th>
                    <Th>{t("admin.activity.column.card")}</Th>
                    <Th>{t("admin.activity.column.created")}</Th>
                  </tr>
                </thead>
                <tbody>
                  {detail.recentActivity.map((entry: AdminActivityRowDto) => (
                    <tr key={entry.id}>
                      <Td label={t("admin.activity.column.type")}>
                        <span className="rounded border border-border bg-hover/40 px-1.5 py-0.5 font-mono text-ui-meta text-muted-foreground">
                          {entry.type}
                        </span>
                      </Td>
                      <Td label={t("admin.activity.column.board")}>
                        <EntityLink to={boardHref(entry.boardId)}>
                          {entry.boardTitle}
                        </EntityLink>
                      </Td>
                      <Td label={t("admin.activity.column.card")}>
                        {entry.cardId ? (
                          <EntityLink to={cardHref(entry.cardId)}>
                            {entry.cardTitle ?? entry.cardId.slice(0, 8)}
                          </EntityLink>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </Td>
                      <Td label={t("admin.activity.column.created")}>
                        <DateCell value={entry.createdAt} />
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              {footer("activity", detail.recentActivity.length)}
            </>
          )
        ) : null}
      </Panel>
    </div>
  );
}
