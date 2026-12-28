import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import {
  Link,
  useLocation,
  useParams,
  useSearchParams,
} from "react-router-dom";
import {
  ArrowLeft,
  ArrowDownLeft,
  ArrowUpRight,
  Clock,
  RotateCcw,
} from "lucide-react";
import {
  ADMIN_DETAIL_LIMITS,
  LIMITS,
  stripMentionMarkup,
} from "@janosik/shared";
import type {
  AdminCardDetailDto,
  AdminCardDetailSection,
} from "@janosik/shared";
import { formatDate, useHour12, useI18n } from "@/i18n";
import { createId } from "@/utils/id";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { DescriptionEditorHandle } from "@/components/editor/DescriptionEditor";
import { Textarea } from "@/components/ui/textarea";
import { ChunkBoundary as CardFieldsChunkBoundary } from "@/components/ChunkBoundary";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/components/Toast";
import { ApiError } from "@/api/client";
import { adminApi } from "./admin-client";
import { AdminCommentHistoryButton } from "./CommentHistoryDialog";
import {
  adminAuditEntryHref,
  currentAdminPath,
  readReturnTo,
  withReturnTo,
} from "./admin-navigation";
import { useAdminT } from "./admin-i18n";
import {
  AttachmentDownloadButton,
  AttachmentThumb,
  DateCell,
  EntityLink,
  IdCell,
  IdentityLink,
  JsonCell,
  LabelChip,
  SizeCell,
} from "./cells";
import { RowActions, type EntityAction } from "./row-actions";

/**
 * Live cards mount both editors together. One lazy chunk compresses their
 * shared imports and UI code while each editor keeps its own render boundary.
 */
const CardFieldsPanel = lazy(() =>
  import("./card-detail-editors").then((module) => ({
    default: module.CardFieldsPanel,
  })),
);

const CardRelationsPanel = lazy(() =>
  import("./card-detail-editors").then((module) => ({
    default: module.CardRelationsPanel,
  })),
);

/**
 * The same WYSIWYG markdown surface as the board card dialog. The admin route
 * keeps it in its own chunk: support staff edit a description occasionally,
 * while the rest of the admin shell should not carry MDXEditor.
 */
const DescriptionEditor = lazy(() =>
  import("@/components/editor/DescriptionEditor").then((module) => ({
    default: module.DescriptionEditor,
  })),
);

/**
 * The admin's established name for the shared chunk boundary — the public
 * share reuses the same class for its markdown viewer (JC-128).
 */
export { CardFieldsChunkBoundary };

export function CardFieldsFallback() {
  const t = useAdminT();
  return (
    <Panel
      className="flex flex-wrap items-center justify-between gap-3 p-3"
      data-testid="admin-card-fields-error"
    >
      <p role="alert" className="text-ui-label text-(--agent-tone-danger)">
        {t("admin.cards.fields.loadFailed")}
      </p>
      <Button
        size="sm"
        variant="outline"
        data-testid="admin-card-fields-reload"
        onClick={() => window.location.reload()}
      >
        <RotateCcw className="h-3.5 w-3.5" aria-hidden />
        {t("admin.cards.fields.reload")}
      </Button>
    </Panel>
  );
}

export function CardRelationsFallback() {
  const t = useAdminT();
  return (
    <Panel
      className="flex flex-wrap items-center justify-between gap-3 p-3"
      data-testid="admin-card-relations-load-error"
    >
      <p role="alert" className="text-ui-label text-(--agent-tone-danger)">
        {t("admin.cards.relations.loadFailed")}
      </p>
      <Button
        size="sm"
        variant="outline"
        data-testid="admin-card-relations-load-reload"
        onClick={() => window.location.reload()}
      >
        <RotateCcw className="h-3.5 w-3.5" aria-hidden />
        {t("admin.cards.fields.reload")}
      </Button>
    </Panel>
  );
}

const userHref = (id: string) => `/admin/users/${id}`;
import {
  Badge,
  CharCount,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  FilterTabs,
  ListWindowFooter,
  OwnerAttributionNotice,
  PageHeader,
  Panel,
  Table,
  Td,
  Th,
} from "./ui";
import { AdminDetailSkeleton } from "./skeletons";

/**
 * Card detail (TASK-48) — the full card graph: meta, labels, checklists,
 * links in both directions, comments, attachments and a merged timeline of
 * Activity rows (membership/comment feed) and board commands.
 */

const cardHref = (id: string) => `/admin/cards/${id}`;
const boardHref = (id: string) => `/admin/boards/${id}`;

function MetaItem({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-0.5">
      <p className="text-ui-micro uppercase tracking-wide text-muted-foreground">
        {label}
      </p>
      <div className="truncate text-ui-label">{children}</div>
    </div>
  );
}

/** Merge one refreshed section without dropping the other windows. */
function mergeSection(
  previous: AdminCardDetailDto,
  page: AdminCardDetailDto,
  section: AdminCardDetailSection,
  append: boolean,
): AdminCardDetailDto {
  const pageWindow = page.windows[section];
  // `Load more` requests the next page without re-sending the anchor (the
  // server would centre again). Keep the marker so the highlighted row and
  // the "linked from search" note survive appending.
  const mergedWindow =
    append && pageWindow.anchor === null
      ? { ...pageWindow, anchor: previous.windows[section].anchor }
      : pageWindow;
  const next: AdminCardDetailDto = {
    ...previous,
    hidden: page.hidden,
    windows: { ...previous.windows, [section]: mergedWindow },
  };
  switch (section) {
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
    case "timeline":
      return {
        ...next,
        timeline: append
          ? [...previous.timeline, ...page.timeline]
          : page.timeline,
      };
  }
}

export function CardDetailPage() {
  const { cardId = "" } = useParams();
  const t = useAdminT();
  const toast = useToast();
  const { lang } = useI18n();
  const hour12 = useHour12();
  const location = useLocation();
  const [detail, setDetail] = useState<AdminCardDetailDto | null>(null);
  const [error, setError] = useState<{
    status: number;
    requestId?: string;
  } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [descriptionOpen, setDescriptionOpen] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState("");
  const [descriptionBusy, setDescriptionBusy] = useState(false);
  const [descriptionError, setDescriptionError] = useState<string | null>(null);
  const [sectionLoading, setSectionLoading] =
    useState<AdminCardDetailSection | null>(null);

  const [reloadKey, setReloadKey] = useState(0);
  const [dismissedAnchor, setDismissedAnchor] = useState<string | null>(null);
  const descriptionInputId = useId();
  const descriptionEditor = useRef<DescriptionEditorHandle | null>(null);
  const scrolledAnchor = useRef<string | null>(null);
  const [searchParams] = useSearchParams();
  const requestedBack = readReturnTo(searchParams);
  const commentAnchor = searchParams.get("comment");
  const attachmentAnchor = searchParams.get("attachment");
  const anchor = commentAnchor ?? attachmentAnchor;
  const anchorDismissed = anchor !== null && dismissedAnchor === anchor;
  const anchorParamSection: AdminCardDetailSection | null = commentAnchor
    ? "comments"
    : attachmentAnchor
      ? "attachments"
      : null;

  const load = () => {
    setError(null);
    setReloadKey((key) => key + 1);
  };

  useEffect(() => {
    let active = true;
    adminApi
      .cardDetail(cardId, anchor ? { anchor } : {})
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
  }, [cardId, reloadKey, anchor]);

  // A centred window can put the highlighted row below the 24rem table
  // viewport. Scroll it into view once per anchor, not on every page append.
  useEffect(() => {
    if (anchor === null || anchorDismissed) return;
    if (scrolledAnchor.current === anchor) return;
    const row = document.querySelector('[data-anchor="true"]');
    if (row === null) return;
    scrolledAnchor.current = anchor;
    row.scrollIntoView?.({ block: "center" });
  }, [detail, anchor, anchorDismissed]);

  /** Refresh one section window; `Load more` appends, a filter resets. */
  const loadSection = async (
    section: AdminCardDetailSection,
    params: {
      offset: number;
      limit?: number;
      includeDeleted?: boolean;
      append: boolean;
      /** Re-centre on this row instead of using `offset`. */
      anchor?: string;
    },
  ) => {
    setSectionLoading(section);
    try {
      const page = await adminApi.cardDetail(cardId, {
        section,
        offset: params.offset,
        limit: params.limit ?? ADMIN_DETAIL_LIMITS.card,
        ...(params.includeDeleted ? { includeDeleted: true } : {}),
        ...(params.anchor ? { anchor: params.anchor } : {}),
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

  const clearAnchor = (section: AdminCardDetailSection) => {
    if (anchor !== null) setDismissedAnchor(anchor);
    void loadSection(section, {
      offset: 0,
      includeDeleted: detail?.windows[section].includeDeleted,
      append: false,
    });
  };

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
    return <AdminDetailSkeleton variant="card" />;
  }

  const { card } = detail;
  const reload = load;
  const refreshAfterFieldSave = (
    patch?: Partial<AdminCardDetailDto["card"]>,
  ) => {
    if (patch !== undefined) {
      setDetail((current) =>
        current?.card.id === card.id
          ? { ...current, card: { ...current.card, ...patch } }
          : current,
      );
    }
    reload();
  };

  const openDescriptionEditor = () => {
    setDescriptionDraft(card.description ?? "");
    setDescriptionError(null);
    setDescriptionOpen(true);
  };

  const saveDescription = async (event: React.FormEvent) => {
    event.preventDefault();
    if (descriptionBusy) return;
    if (descriptionDraft.trim() === (card.description ?? "").trim()) {
      setDescriptionOpen(false);
      setDescriptionError(null);
      return;
    }
    setDescriptionBusy(true);
    setDescriptionError(null);
    try {
      await adminApi.sendBoardCommand(card.boardId, {
        commandId: createId(),
        action: {
          type: "UPDATE_CARD",
          cardId: card.id,
          description: descriptionDraft,
          at: Date.now(),
        },
      });
      toast.success(t("admin.cards.toast.descriptionSaved"));
      setDescriptionOpen(false);
      reload();
    } catch (cause) {
      if (cause instanceof ApiError) {
        if (cause.status === 403) {
          setDescriptionError(t("admin.common.forbidden"));
        } else if (cause.status === 404) {
          setDescriptionError(t("admin.cards.description.errorNotFound"));
        } else if (cause.status === 400) {
          setDescriptionError(t("admin.cards.description.errorInvalid"));
        } else if (cause.status === 409) {
          setDescriptionError(t("admin.cards.description.errorConflict"));
        } else if (lang === "en" && cause.messageText) {
          setDescriptionError(cause.messageText);
        } else {
          setDescriptionError(t("admin.common.actionFailed"));
        }
      } else {
        setDescriptionError(t("admin.common.actionFailed"));
      }
    } finally {
      setDescriptionBusy(false);
    }
  };

  const footer = (section: AdminCardDetailSection, shown: number) => {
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
        testId={`admin-card-${section}`}
      />
    );
  };

  /**
   * Reload one block after a per-row write. The mutated row may now be
   * soft-deleted/revoked, so include the inactive rows to keep it visible
   * with its new state instead of silently dropping it from the live window.
   * Refresh the whole already-loaded range from offset 0 rather than only the
   * current page: otherwise a write after `Load more` would discard the rows
   * above it and shift the footer to a bogus window.
   */
  const reloadSection = (section: "comments" | "attachments") => {
    const window = detail.windows[section];
    const loaded =
      section === "comments"
        ? detail.comments.length
        : detail.attachments.length;
    void loadSection(section, {
      // An anchored block is already centred around one row (TASK-176.3):
      // ask for the same anchor again so a write cannot turn its note into
      // "the linked row is not available" for a row that still exists.
      offset: window.anchor === null ? 0 : window.offset,
      // Rows already loaded plus the previously hidden ones: a row that was
      // visible before the write must stay inside the refreshed range. After
      // the first write the window already includes hidden rows, so adding
      // them again would inflate the range on every action.
      limit: Math.min(
        Math.max(
          loaded + (window.includeDeleted ? 0 : detail.hidden[section]),
          ADMIN_DETAIL_LIMITS.card,
        ),
        ADMIN_DETAIL_LIMITS.max,
      ),
      includeDeleted: true,
      append: false,
      ...(window.anchor === null ? {} : { anchor: window.anchor }),
    });
  };

  const moderationFilter = (section: "comments" | "attachments") => {
    const window = detail.windows[section];
    const hidden = detail.hidden[section];
    if (hidden === 0 && !window.includeDeleted) return null;
    return (
      <div
        className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2"
        data-testid={`admin-card-filter-${section}`}
      >
        <FilterTabs<"live" | "all">
          value={window.includeDeleted ? "all" : "live"}
          options={[
            { value: "live", label: t("admin.common.live") },
            {
              value: "all",
              label: `${t("admin.common.showDeleted")} (${hidden})`,
            },
          ]}
          onChange={(value) => {
            // Changing the population invalidates the centred slice; drop
            // the anchor marker instead of claiming the row disappeared.
            if (anchor !== null) setDismissedAnchor(anchor);
            void loadSection(section, {
              offset: 0,
              includeDeleted: value === "all",
              append: false,
            });
          }}
        />
      </div>
    );
  };

  const anchorNote = (section: AdminCardDetailSection) => {
    const window = detail.windows[section];
    if (anchorDismissed) return null;
    if (window.anchor !== null) {
      return (
        <div
          className="flex flex-wrap items-center gap-2 border-b border-warning/30 bg-warning/5 px-3 py-1.5 text-ui-meta text-muted-foreground"
          data-testid={`admin-card-anchor-${section}`}
        >
          <span>{t("admin.common.anchorHint")}</span>
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-ui-meta"
            onClick={() => clearAnchor(section)}
          >
            {t("admin.common.showFromStart")}
          </Button>
        </div>
      );
    }
    if (anchorParamSection === section) {
      return (
        <p
          className="border-b border-warning/30 bg-warning/5 px-3 py-1.5 text-ui-meta text-muted-foreground"
          data-testid={`admin-card-anchor-missing-${section}`}
        >
          {t("admin.common.anchorMissing")}
        </p>
      );
    }
    return null;
  };

  const run = async (label: string, action: () => Promise<unknown>) => {
    try {
      await action();
      toast.success(label);
      reload();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 403) {
        toast.error(t("admin.common.forbidden"));
      } else {
        toast.error(t("admin.common.actionFailed"));
      }
    }
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4"
      data-testid="admin-card-detail-scroll"
    >
      <div className="flex min-w-0 items-start gap-2">
        <Button
          size="icon"
          variant="ghost"
          className="h-7 w-7 shrink-0 max-lg:h-11 max-lg:w-11"
          asChild
        >
          <Link
            to={requestedBack ?? boardHref(card.boardId)}
            aria-label={t("admin.common.back")}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
          </Link>
        </Button>
        <div className="min-w-0 flex-1">
          <PageHeader
            title={card.title}
            subtitle={`${card.boardTitle} · ${card.columnTitle}`}
            actions={
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="admin-card-detail-actions"
                  >
                    {t("admin.common.actions")}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {card.deletedAt === null ? (
                    <DropdownMenuItem
                      data-testid="admin-card-edit-description"
                      onSelect={openDescriptionEditor}
                    >
                      {t("admin.cards.action.editDescription")}
                    </DropdownMenuItem>
                  ) : null}
                  {card.archivedAt === null ? (
                    <DropdownMenuItem
                      onSelect={() =>
                        void run(t("admin.cards.action.archive"), () =>
                          adminApi.archiveCard(card.id),
                        )
                      }
                    >
                      {t("admin.cards.action.archive")}
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem
                      onSelect={() =>
                        void run(t("admin.cards.action.unarchive"), () =>
                          adminApi.unarchiveCard(card.id),
                        )
                      }
                    >
                      {t("admin.cards.action.unarchive")}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    className="text-(--agent-tone-danger) focus:text-(--agent-tone-danger)"
                    onSelect={() => setConfirmDelete(true)}
                  >
                    {t("admin.cards.action.delete")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            }
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <IdCell id={card.id} />
        {card.deletedAt !== null ? (
          <Badge variant="danger" data-testid="admin-card-status">
            {t("admin.status.deleted")}
          </Badge>
        ) : card.archivedAt !== null ? (
          <Badge variant="warning" data-testid="admin-card-status">
            {t("admin.status.archived")}
          </Badge>
        ) : (
          <Badge variant="success" data-testid="admin-card-status">
            {t("admin.status.active")}
          </Badge>
        )}
        {card.priority !== null ? (
          <Badge variant="primary" data-testid="admin-card-priority-badge">
            {card.priority}
          </Badge>
        ) : null}
        {card.dueDate !== null ? (
          <span className="inline-flex items-center gap-1 text-ui-meta text-muted-foreground">
            <Clock className="h-3 w-3" aria-hidden />
            {formatDate(card.dueDate, lang, hour12)}
          </span>
        ) : null}
      </div>

      <Panel
        className="grid grid-cols-2 gap-3 p-3 sm:grid-cols-4 lg:grid-cols-6"
        data-testid="admin-card-detail-meta"
      >
        <MetaItem label={t("admin.cardDetail.board")}>
          <EntityLink to={boardHref(card.boardId)}>
            {card.boardTitle}
          </EntityLink>
        </MetaItem>
        <MetaItem label={t("admin.cardDetail.column")}>
          {card.columnTitle}
        </MetaItem>
        <MetaItem label={t("admin.cardDetail.created")}>
          <DateCell value={card.createdAt} />
        </MetaItem>
        <MetaItem label={t("admin.cardDetail.updated")}>
          <DateCell value={card.updatedAt} />
        </MetaItem>
        <MetaItem label={t("admin.cardDetail.version")}>
          <span className="tabular-nums">{card.version}</span>
        </MetaItem>
        <MetaItem label={t("admin.cardDetail.createdBy")}>
          {detail.createdBy ? (
            <EntityLink to={userHref(detail.createdBy.actorId)}>
              {detail.createdBy.actorEmail}
            </EntityLink>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </MetaItem>
        <MetaItem label={t("admin.cardDetail.assignee")}>
          {card.assigneeId ? (
            <EntityLink
              to={userHref(card.assigneeId)}
              copyValue={card.assigneeEmail ?? undefined}
            >
              {card.assigneeDisplayName ?? card.assigneeEmail}
            </EntityLink>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </MetaItem>
        <MetaItem label={t("admin.cardDetail.lastActor")}>
          <IdentityLink
            id={card.lastActorId}
            label={card.lastActorEmail}
            href={userHref}
            testId="admin-card-last-actor"
          />
        </MetaItem>
      </Panel>

      {card.deletedAt === null ? (
        <div className="grid min-w-0 gap-3 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
          <div className="min-w-0">
            <CardFieldsChunkBoundary fallback={<CardFieldsFallback />}>
              <Suspense
                fallback={
                  <div
                    data-testid="admin-card-fields-loading"
                    className="h-48 animate-pulse rounded-xl border border-border bg-card/70"
                  />
                }
              >
                <CardFieldsPanel
                  key={card.id}
                  card={card}
                  cardLabels={detail.labels}
                  onSaved={refreshAfterFieldSave}
                />
              </Suspense>
            </CardFieldsChunkBoundary>
          </div>
          <div className="min-w-0">
            <CardFieldsChunkBoundary fallback={<CardRelationsFallback />}>
              <Suspense
                fallback={
                  <div
                    data-testid="admin-card-relations-loading"
                    className="h-48 animate-pulse rounded-xl border border-border bg-card/70"
                  />
                }
              >
                <CardRelationsPanel
                  key={card.id}
                  card={card}
                  checklists={detail.checklists}
                  linksOut={detail.linksOut}
                  linksIn={detail.linksIn}
                  onSaved={reload}
                />
              </Suspense>
            </CardFieldsChunkBoundary>
          </div>
        </div>
      ) : null}

      {card.description ? (
        <Panel className="p-3" data-testid="admin-card-detail-description">
          <p className="pb-1 text-ui-micro uppercase tracking-wide text-muted-foreground">
            {t("admin.cardDetail.description")}
          </p>
          <CardFieldsChunkBoundary
            fallback={
              <p className="whitespace-pre-wrap break-words text-ui-label text-foreground">
                {stripMentionMarkup(card.description)}
              </p>
            }
          >
            <Suspense
              fallback={
                <p className="whitespace-pre-wrap break-words text-ui-label text-foreground">
                  {stripMentionMarkup(card.description)}
                </p>
              }
            >
              <DescriptionEditor
                // MDXEditor treats `markdown` as an initial value; remount when
                // the saved body changes so the panel never shows stale text.
                key={`${card.id}:${card.description}`}
                readOnly
                value={card.description}
                contentClassName="janosik-md-flush"
              />
            </Suspense>
          </CardFieldsChunkBoundary>
        </Panel>
      ) : null}

      {detail.labels.length > 0 ? (
        <div
          className="flex flex-wrap items-center gap-1.5"
          data-testid="admin-card-detail-labels"
        >
          {detail.labels.map((label) => (
            <LabelChip key={label.id} name={label.name} color={label.color} />
          ))}
        </div>
      ) : null}

      {card.deletedAt !== null && detail.checklists.length > 0 ? (
        <Panel
          className="space-y-2.5 p-3"
          data-testid="admin-card-detail-checklists"
        >
          <p className="text-ui-micro uppercase tracking-wide text-muted-foreground">
            {t("admin.cardDetail.checklists")}
          </p>
          {detail.checklists.map((checklist) => {
            const live = checklist.items.filter(
              (item) => item.deletedAt === null,
            );
            const done = live.filter((item) => item.done).length;
            return (
              <div key={checklist.id} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-ui-label font-medium">{checklist.title}</p>
                  <span className="tabular-nums text-ui-meta text-muted-foreground">
                    {done}/{live.length}
                  </span>
                </div>
                <ul className="space-y-0.5 pl-3">
                  {live.map((item) => (
                    <li
                      key={item.id}
                      className="flex items-center gap-1.5 text-ui-label"
                    >
                      <span
                        className={
                          item.done
                            ? "text-(--agent-tone-success)"
                            : "text-muted-foreground"
                        }
                        aria-hidden
                      >
                        {item.done ? "☑" : "☐"}
                      </span>
                      <span
                        className={
                          item.done ? "text-muted-foreground line-through" : ""
                        }
                      >
                        {item.text}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </Panel>
      ) : null}

      {card.deletedAt !== null &&
      detail.linksOut.length + detail.linksIn.length > 0 ? (
        <Panel className="p-3" data-testid="admin-card-detail-links">
          <p className="pb-1.5 text-ui-micro uppercase tracking-wide text-muted-foreground">
            {t("admin.cardDetail.links")}
          </p>
          <ul className="space-y-1">
            {detail.linksOut.map((link) => (
              <li
                key={link.id}
                className="flex items-center gap-2 text-ui-label"
              >
                <ArrowUpRight
                  className="h-3.5 w-3.5 text-muted-foreground"
                  aria-hidden
                />
                <span className="rounded border border-border bg-hover/40 px-1.5 py-0.5 font-mono text-ui-meta text-muted-foreground">
                  {link.type}
                </span>
                <EntityLink to={cardHref(link.otherCardId)}>
                  {link.otherCardTitle}
                </EntityLink>
                {link.deletedAt !== null ? (
                  <Badge variant="danger">{t("admin.status.deleted")}</Badge>
                ) : null}
              </li>
            ))}
            {detail.linksIn.map((link) => (
              <li
                key={link.id}
                className="flex items-center gap-2 text-ui-label"
              >
                <ArrowDownLeft
                  className="h-3.5 w-3.5 text-muted-foreground"
                  aria-hidden
                />
                <span className="rounded border border-border bg-hover/40 px-1.5 py-0.5 font-mono text-ui-meta text-muted-foreground">
                  {link.type}
                </span>
                <EntityLink to={cardHref(link.otherCardId)}>
                  {link.otherCardTitle}
                </EntityLink>
                {link.deletedAt !== null ? (
                  <Badge variant="danger">{t("admin.status.deleted")}</Badge>
                ) : null}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {detail.attachments.length > 0 ||
      detail.windows.attachments.total + detail.hidden.attachments > 0 ||
      anchorParamSection === "attachments" ? (
        <Panel
          className="shrink-0 overflow-hidden"
          data-testid="admin-card-detail-attachments"
        >
          {anchorNote("attachments")}
          {moderationFilter("attachments")}
          {detail.attachments.length === 0 ? (
            <EmptyState />
          ) : (
            <Table maxHeight="20rem">
              <thead>
                <tr>
                  <Th>{t("admin.attachments.column.file")}</Th>
                  <Th>{t("admin.attachments.column.size")}</Th>
                  <Th>{t("admin.attachments.column.uploader")}</Th>
                  <Th>{t("admin.attachments.column.created")}</Th>
                  <Th>{t("admin.attachments.column.status")}</Th>
                  <Th className="w-10 text-right">
                    <span className="sr-only">{t("admin.common.actions")}</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {detail.attachments.map((file) => {
                  const anchored =
                    !anchorDismissed &&
                    detail.windows.attachments.anchor === file.id;
                  return (
                    <tr
                      key={file.id}
                      data-anchor={anchored ? "true" : undefined}
                      aria-current={anchored ? "true" : undefined}
                      className={anchored ? "bg-warning/10" : undefined}
                    >
                      <Td label={t("admin.attachments.column.file")}>
                        <span className="inline-flex items-center gap-2">
                          <AttachmentThumb
                            attachmentId={file.id}
                            mimeType={file.mimeType}
                            fileName={file.fileName}
                          />
                          {file.fileName}
                          <AttachmentDownloadButton
                            attachmentId={file.id}
                            fileName={file.fileName}
                          />
                        </span>
                      </Td>
                      <Td label={t("admin.attachments.column.size")}>
                        <SizeCell bytes={file.sizeBytes} />
                      </Td>
                      <Td label={t("admin.attachments.column.uploader")}>
                        <EntityLink
                          to={userHref(file.uploadedById)}
                          copyValue={file.uploadedByEmail}
                        >
                          {file.uploadedByEmail}
                        </EntityLink>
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
                      <Td label="" className="text-right">
                        <RowActions
                          testId={`admin-card-attachment-actions-${file.id}`}
                          actions={
                            file.deletedAt === null
                              ? [
                                  {
                                    label: t("admin.attachments.action.delete"),
                                    destructive: true,
                                    confirmTitle: t(
                                      "admin.attachments.confirm.delete.title",
                                      { name: file.fileName },
                                    ),
                                    confirmBody: t(
                                      "admin.attachments.confirm.delete.body",
                                    ),
                                    run: () =>
                                      adminApi.deleteAttachment(file.id),
                                  } satisfies EntityAction,
                                ]
                              : []
                          }
                          reload={() => reloadSection("attachments")}
                        />
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
          {detail.windows.attachments.total + detail.hidden.attachments > 0
            ? footer("attachments", detail.attachments.length)
            : null}
        </Panel>
      ) : null}

      {detail.comments.length > 0 ||
      detail.windows.comments.total + detail.hidden.comments > 0 ||
      anchorParamSection === "comments" ? (
        <Panel
          className="shrink-0 overflow-hidden"
          data-testid="admin-card-detail-comments"
        >
          {anchorNote("comments")}
          {moderationFilter("comments")}
          {detail.comments.length === 0 ? (
            <EmptyState />
          ) : (
            <Table maxHeight="24rem">
              <thead>
                <tr>
                  <Th>{t("admin.comments.column.text")}</Th>
                  <Th>{t("admin.comments.column.author")}</Th>
                  <Th>{t("admin.comments.column.created")}</Th>
                  <Th>{t("admin.comments.column.status")}</Th>
                  <Th className="w-10 text-right">
                    <span className="sr-only">{t("admin.common.actions")}</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {detail.comments.map((comment) => {
                  const anchored =
                    !anchorDismissed &&
                    detail.windows.comments.anchor === comment.id;
                  return (
                    <tr
                      key={comment.id}
                      data-anchor={anchored ? "true" : undefined}
                      aria-current={anchored ? "true" : undefined}
                      className={anchored ? "bg-warning/10" : undefined}
                    >
                      <Td
                        label={t("admin.comments.column.text")}
                        className="max-w-[30rem] whitespace-normal break-words [overflow-wrap:anywhere]"
                      >
                        <div className="flex min-w-0 max-w-full flex-col items-start gap-1">
                          <div className="min-w-0 max-w-full break-words [overflow-wrap:anywhere]">
                            {stripMentionMarkup(comment.text)}
                          </div>
                          <AdminCommentHistoryButton comment={comment} />
                        </div>
                      </Td>
                      <Td label={t("admin.comments.column.author")}>
                        <EntityLink
                          to={userHref(comment.authorId)}
                          copyValue={comment.authorEmail}
                          testId={`admin-card-comment-author-${comment.id}`}
                        >
                          {comment.authorEmail}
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
                          testId={`admin-card-comment-actions-${comment.id}`}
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
                  );
                })}
              </tbody>
            </Table>
          )}
          {detail.windows.comments.total + detail.hidden.comments > 0
            ? footer("comments", detail.comments.length)
            : null}
        </Panel>
      ) : null}

      <Panel className="p-3" data-testid="admin-card-detail-timeline">
        <p className="pb-1.5 text-ui-micro uppercase tracking-wide text-muted-foreground">
          {t("admin.cardDetail.timeline")}
        </p>
        {detail.timeline.length === 0 ? (
          <EmptyState />
        ) : (
          <ul className="space-y-1.5">
            {detail.timeline.map((event) => (
              <li
                key={`${event.kind}-${event.id}`}
                className="flex flex-wrap items-start gap-2 text-ui-label"
              >
                <span
                  className={
                    event.kind === "command"
                      ? "rounded border border-border bg-hover/40 px-1.5 py-0.5 font-mono text-ui-meta text-muted-foreground"
                      : "rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 font-mono text-ui-meta text-(--agent-tone-primary)"
                  }
                >
                  {event.type}
                </span>
                <span className="min-w-0 break-words text-muted-foreground">
                  <EntityLink
                    to={userHref(event.actorId)}
                    copyValue={event.actorEmail}
                    testId={`admin-card-timeline-actor-${event.kind}-${event.id}`}
                  >
                    {event.actorEmail}
                  </EntityLink>
                </span>
                {event.details && !event.type.startsWith("comment_") ? (
                  <JsonCell value={event.details} />
                ) : null}
                <span className="ml-auto flex shrink-0 items-center gap-2 tabular-nums text-ui-meta text-muted-foreground">
                  {event.kind === "command" && event.auditId ? (
                    <Link
                      to={withReturnTo(
                        adminAuditEntryHref(event.id),
                        currentAdminPath(location),
                      )}
                      data-testid={`admin-card-timeline-audit-command-${event.id}`}
                      aria-label={t("admin.cardDetail.timelineAuditLabel", {
                        commandId: event.id,
                        cardId: card.id,
                      })}
                      className="shrink-0 whitespace-nowrap font-medium text-(--agent-tone-primary) underline-offset-2 hover:underline"
                    >
                      {t("admin.cardDetail.timelineAudit")}
                    </Link>
                  ) : null}
                  {formatDate(event.createdAt, lang, hour12)}
                </span>
              </li>
            ))}
          </ul>
        )}
        {detail.windows.timeline.total > 0
          ? footer("timeline", detail.timeline.length)
          : null}
      </Panel>

      <Dialog
        open={descriptionOpen}
        onOpenChange={(next) => {
          if (!next) {
            setDescriptionOpen(false);
            setDescriptionError(null);
          }
        }}
      >
        <DialogContent
          className="max-h-[85vh] max-w-2xl overflow-y-auto"
          data-testid="admin-card-description-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("admin.cards.description.title")}</DialogTitle>
            <DialogDescription className="text-ui-label">
              {card.title}
            </DialogDescription>
          </DialogHeader>
          <form noValidate onSubmit={saveDescription} className="space-y-3">
            <OwnerAttributionNotice testId="admin-card-description-owner-notice" />
            <Field
              label={t("admin.cards.description.label")}
              htmlFor={descriptionInputId}
              onLabelClick={() => descriptionEditor.current?.focus()}
              counter={
                <CharCount value={descriptionDraft} max={LIMITS.description} />
              }
            >
              <div data-testid="admin-card-description-input">
                <CardFieldsChunkBoundary
                  fallback={
                    <Textarea
                      id={descriptionInputId}
                      value={descriptionDraft}
                      maxLength={LIMITS.description}
                      rows={6}
                      onChange={(event) =>
                        setDescriptionDraft(event.target.value)
                      }
                    />
                  }
                >
                  <Suspense
                    fallback={
                      <div
                        aria-hidden
                        className="h-[230px] animate-pulse rounded-md bg-muted"
                      />
                    }
                  >
                    <DescriptionEditor
                      // The dialog body unmounts on close; keying by card makes
                      // the initial markdown read explicit across card changes.
                      key={card.id}
                      ref={descriptionEditor}
                      value={descriptionDraft}
                      onChange={setDescriptionDraft}
                      maxLength={LIMITS.description}
                      ariaLabel={t("admin.cards.description.label")}
                    />
                  </Suspense>
                </CardFieldsChunkBoundary>
              </div>
            </Field>
            {descriptionError !== null ? (
              <p
                role="alert"
                data-testid="admin-card-description-error"
                className="text-ui-label text-(--agent-tone-danger)"
              >
                {descriptionError}
              </p>
            ) : null}
            <DialogFooter className="gap-2">
              <Button
                size="sm"
                type="button"
                variant="ghost"
                disabled={descriptionBusy}
                onClick={() => setDescriptionOpen(false)}
              >
                {t("admin.common.cancel")}
              </Button>
              <Button
                size="sm"
                type="submit"
                data-testid="admin-card-description-submit"
                disabled={
                  descriptionBusy ||
                  descriptionDraft.length > LIMITS.description
                }
              >
                {t("admin.cards.description.submit")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDelete}
        title={t("admin.cards.confirm.delete.title", { title: card.title })}
        body={t("admin.cards.confirm.delete.body")}
        confirmLabel={t("admin.cards.action.delete")}
        onConfirm={() => {
          setConfirmDelete(false);
          void run(t("admin.cards.action.delete"), () =>
            adminApi.deleteCard(card.id),
          );
        }}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  );
}
