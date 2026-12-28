import { useEffect, useRef, useState } from "react";
import {
  Link,
  useLocation,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { ArrowLeft, ExternalLink, MoreHorizontal } from "lucide-react";
import type { AdminBoardDetailDto } from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/components/Toast";
import { ApiError } from "@/api/client";
import { adminApi } from "./admin-client";
import {
  adminActivityHref,
  adminAttachmentsHref,
  adminCardsHref,
  adminCommentsHref,
  adminCommandsHref,
  currentAdminPath,
  readReturnTo,
  withReturnTo,
} from "./admin-navigation";
import { routes } from "@/routes";
import { roleLabelKey, useAdminT } from "./admin-i18n";
import {
  DateCell,
  EntityLink,
  IdCell,
  IdentityLink,
  LabelChip,
  NumberCell,
  RoleBadge,
} from "./cells";
import {
  Badge,
  ConfirmDialog,
  ErrorState,
  Field,
  PageHeader,
  Panel,
  Table,
  Td,
  Th,
} from "./ui";
import { AdminDetailSkeleton } from "./skeletons";
import { BoardEpicsPanel } from "./BoardEpicsPanel";
import { fieldError } from "./validation";

/**
 * Board detail (TASK-48) — meta, live counters, the member roster, columns
 * and labels; the visual content editor stays on the existing board content
 * page (same aggregate as the user app).
 */

const userHref = (id: string) => `/admin/users/${id}`;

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

function CountItem({
  label,
  value,
  to,
  testId,
}: {
  label: string;
  value: number;
  /** Addressable list for this counter (TASK-176.6). */
  to?: string;
  testId?: string;
}) {
  const body = (
    <>
      <p className="truncate text-ui-micro uppercase tracking-wide text-muted-foreground">
        {label}
      </p>
      <p
        className={
          to === undefined
            ? "text-ui-body font-semibold tabular-nums"
            : "text-ui-body font-semibold tabular-nums decoration-primary/50 underline-offset-2 group-hover:underline"
        }
      >
        {value}
      </p>
    </>
  );
  if (to === undefined) {
    return <div className="min-w-0">{body}</div>;
  }
  return (
    <Link
      to={to}
      data-testid={testId}
      className="group min-w-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {body}
    </Link>
  );
}

export function BoardDetailPage() {
  const { boardId = "" } = useParams();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const t = useAdminT();
  const toast = useToast();
  const [detail, setDetail] = useState<AdminBoardDetailDto | null>(null);
  const [error, setError] = useState<{
    status: number;
    requestId?: string;
  } | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [newEmail, setNewEmail] = useState("");
  const [newRole, setNewRole] = useState("MEMBER");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const addingRef = useRef(false);
  const emailRef = useRef<HTMLInputElement | null>(null);

  const memberEmailError = fieldError(t, newEmail, {
    required: true,
    email: true,
  });
  const memberFieldError =
    addError ?? (newEmail.trim() === "" ? null : memberEmailError);

  const [reloadKey, setReloadKey] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);

  const load = () => {
    setError(null);
    setReloadKey((key) => key + 1);
  };

  useEffect(() => {
    let active = true;
    adminApi
      .boardDetail(boardId)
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
  }, [boardId, reloadKey]);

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
    return <AdminDetailSkeleton variant="board" />;
  }

  const { board } = detail;
  const reload = load;
  // A counter is a deep link into the same list context: the list's back
  // control returns to this board (TASK-176.5/176.6).
  const listReturnTo = currentAdminPath(location);
  const counterHref = (href: string) => withReturnTo(href, listReturnTo);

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

  const addMember = async () => {
    if (addingRef.current || memberEmailError !== null) return;
    addingRef.current = true;
    setAdding(true);
    setAddError(null);
    try {
      await adminApi.addBoardMember(board.id, {
        email: newEmail.trim(),
        role: newRole,
      });
      toast.success(t("admin.boardDetail.member.addDone"));
      setAddOpen(false);
      setNewEmail("");
      reload();
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        cause.code === "limit_exceeded" &&
        (cause.quota?.metric === "members" ||
          (cause.body as { metric?: unknown } | null)?.metric === "members")
      ) {
        setAddError(t("admin.boardDetail.member.quota"));
      } else {
        toast.error(t("admin.common.actionFailed"));
      }
      emailRef.current?.focus();
    } finally {
      addingRef.current = false;
      setAdding(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
      <div className="flex items-start gap-2">
        <Button
          size="icon"
          variant="ghost"
          className="mt-0.5 h-7 w-7 max-lg:h-11 max-lg:w-11"
          asChild
        >
          <Link
            to={readReturnTo(searchParams) ?? "/admin/boards"}
            aria-label={t("admin.common.back")}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
          </Link>
        </Button>
        <div className="min-w-0 flex-1">
          <PageHeader
            title={board.title}
            subtitle={board.ownerEmail ?? undefined}
            actions={
              <>
                <Button
                  asChild
                  size="sm"
                  variant="outline"
                  className="max-lg:min-h-11"
                >
                  <Link
                    to={withReturnTo(
                      routes.adminBoardContent(board.id),
                      listReturnTo,
                    )}
                  >
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                    {t("admin.boards.action.content")}
                  </Link>
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size="sm"
                      variant="outline"
                      className="max-lg:min-h-11"
                      data-testid="admin-board-detail-actions"
                    >
                      {t("admin.common.actions")}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {board.archivedAt === null ? (
                      <DropdownMenuItem
                        onSelect={() => setConfirmArchive(true)}
                      >
                        {t("admin.boards.action.archive")}
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem
                        onSelect={() =>
                          void run(t("admin.boards.action.unarchive"), () =>
                            adminApi.unarchiveBoard(board.id),
                          )
                        }
                      >
                        {t("admin.boards.action.unarchive")}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      className="text-(--agent-tone-danger) focus:text-(--agent-tone-danger)"
                      onSelect={() => setConfirmDelete(true)}
                    >
                      {t("admin.boards.action.delete")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            }
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <IdCell id={board.id} />
        {board.deletedAt !== null ? (
          <Badge variant="danger" data-testid="admin-board-status">
            {t("admin.status.deleted")}
          </Badge>
        ) : board.archivedAt !== null ? (
          <Badge variant="warning" data-testid="admin-board-status">
            {t("admin.status.archived")}
          </Badge>
        ) : (
          <Badge variant="success" data-testid="admin-board-status">
            {t("admin.status.active")}
          </Badge>
        )}
      </div>

      <Panel
        className="grid grid-cols-2 gap-3 p-3 sm:grid-cols-4 lg:grid-cols-6"
        data-testid="admin-board-detail-meta"
      >
        <MetaItem label={t("admin.boardDetail.owner")}>
          {board.userId ? (
            <EntityLink to={userHref(board.userId)}>
              {board.ownerEmail}
            </EntityLink>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </MetaItem>
        <MetaItem label={t("admin.boardDetail.created")}>
          <DateCell value={board.createdAt} />
        </MetaItem>
        <MetaItem label={t("admin.boardDetail.updated")}>
          <DateCell value={board.updatedAt} />
        </MetaItem>
        <MetaItem label={t("admin.cardDetail.version")}>
          <span className="tabular-nums">{board.version}</span>
        </MetaItem>
        <MetaItem label={t("admin.boardDetail.cardKeyPrefix")}>
          <span data-testid="admin-board-key-prefix" className="font-mono">
            {detail.cardKeyPrefix ?? "—"}
          </span>
        </MetaItem>
      </Panel>

      <Panel
        className="grid grid-cols-3 gap-3 p-3 sm:grid-cols-5 lg:grid-cols-10"
        data-testid="admin-board-detail-counters"
      >
        <CountItem
          label={t("admin.boardDetail.count.members")}
          value={board.counts.members}
        />
        <CountItem
          label={t("admin.boardDetail.count.columns")}
          value={board.counts.columns}
        />
        <CountItem
          label={t("admin.boardDetail.count.cards")}
          value={board.counts.cards}
          to={counterHref(adminCardsHref({ boardId: board.id }))}
          testId="admin-board-counter-cards"
        />
        <CountItem
          label={t("admin.boardDetail.count.labels")}
          value={board.counts.labels}
        />
        <CountItem
          label={t("admin.boardDetail.count.epics")}
          value={board.counts.epics ?? 0}
        />
        <CountItem
          label={t("admin.boardDetail.count.links")}
          value={board.counts.links}
        />
        <CountItem
          label={t("admin.boardDetail.count.comments")}
          value={board.counts.comments}
          to={counterHref(adminCommentsHref(board.id, "active"))}
          testId="admin-board-counter-comments"
        />
        <CountItem
          label={t("admin.boardDetail.count.attachments")}
          value={board.counts.attachments}
          to={counterHref(adminAttachmentsHref(board.id, "active"))}
          testId="admin-board-counter-attachments"
        />
        <CountItem
          label={t("admin.boardDetail.count.commands")}
          value={board.counts.commands}
          to={counterHref(adminCommandsHref(board.id))}
          testId="admin-board-counter-commands"
        />
        <CountItem
          label={t("admin.boardDetail.count.activity")}
          value={board.counts.activity}
          to={counterHref(adminActivityHref(board.id))}
          testId="admin-board-counter-activity"
        />
      </Panel>

      <Panel
        className="flex flex-wrap items-center gap-3 p-3"
        data-testid="admin-board-detail-workflow"
      >
        <div className="min-w-0 flex-1">
          <p className="text-ui-micro uppercase tracking-wide text-muted-foreground">
            {t("admin.workflow.title")}
          </p>
          <p className="mt-0.5 text-ui-label">
            {detail.workflowSummary.present
              ? t("admin.workflow.summary", {
                  state: detail.workflowSummary.enabled
                    ? t("admin.workflow.on")
                    : t("admin.workflow.off"),
                  active: detail.workflowSummary.activeTransitions,
                  count: detail.workflowSummary.transitions,
                })
              : t("admin.workflow.notConfigured")}
          </p>
        </div>
        <Button size="sm" variant="outline" asChild className="max-lg:min-h-11">
          <Link to={routes.adminBoardWorkflow(board.id)}>
            {t("admin.workflow.open")}
          </Link>
        </Button>
      </Panel>

      <BoardEpicsPanel
        key={board.id}
        boardId={board.id}
        epics={detail.epics ?? []}
        canCleanUp={
          board.archivedAt === null &&
          board.deletedAt === null &&
          board.userId !== null
        }
        onReload={reload}
      />

      <Panel data-testid="admin-board-detail-members">
        <div className="flex items-center justify-between px-3 pt-2.5">
          <p className="text-ui-micro uppercase tracking-wide text-muted-foreground">
            {t("admin.boardDetail.members")}
          </p>
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-ui-label max-lg:h-11 max-lg:min-h-11"
            data-testid="admin-board-add-member"
            onClick={() => {
              setAddError(null);
              setAddOpen(true);
            }}
          >
            {t("admin.boardDetail.member.add")}
          </Button>
        </div>
        <Table maxHeight="22rem">
          <thead>
            <tr>
              <Th>{t("admin.userDetail.col.member")}</Th>
              <Th>{t("admin.userDetail.col.role")}</Th>
              <Th>{t("admin.userDetail.col.accepted")}</Th>
              <Th>{t("admin.userDetail.col.expires")}</Th>
              <Th>{t("admin.userDetail.col.invitedBy")}</Th>
              <Th>{t("admin.common.actions")}</Th>
            </tr>
          </thead>
          <tbody>
            {detail.members.map((member) => (
              <tr key={member.id}>
                <Td label={t("admin.userDetail.col.member")}>
                  <EntityLink to={userHref(member.userId)}>
                    {member.userEmail}
                  </EntityLink>
                  {member.userDisabledAt !== null ? (
                    <Badge variant="danger">{t("admin.status.disabled")}</Badge>
                  ) : null}
                </Td>
                <Td label={t("admin.userDetail.col.role")}>
                  <RoleBadge role={member.role} />
                </Td>
                <Td label={t("admin.userDetail.col.accepted")}>
                  {member.acceptedAt === null ? (
                    <Badge variant="warning">{t("admin.status.pending")}</Badge>
                  ) : (
                    <DateCell value={member.acceptedAt} />
                  )}
                </Td>
                <Td label={t("admin.userDetail.col.expires")}>
                  <DateCell value={member.expiresAt} />
                </Td>
                <Td label={t("admin.userDetail.col.invitedBy")}>
                  <IdentityLink
                    id={member.invitedById}
                    label={member.invitedByEmail}
                    href={userHref}
                    testId={`admin-board-member-invited-by-${member.id}`}
                  />
                </Td>
                <Td label={t("admin.common.actions")}>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 w-7 max-lg:h-11 max-lg:w-11 p-0"
                        data-testid={`admin-member-actions-${member.id}`}
                        aria-label={t("admin.common.actions")}
                      >
                        <MoreHorizontal className="h-4 w-4" aria-hidden />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {(["MEMBER", "ADMIN", "VIEWER"] as const)
                        .filter((role) => role !== member.role)
                        .map((role) => (
                          <DropdownMenuItem
                            key={role}
                            onSelect={() =>
                              void run(
                                t("admin.boardDetail.member.roleDone"),
                                () =>
                                  adminApi.updateBoardMember(
                                    board.id,
                                    member.id,
                                    {
                                      role,
                                    },
                                  ),
                              )
                            }
                          >
                            {t(roleLabelKey(role))}
                          </DropdownMenuItem>
                        ))}
                      <DropdownMenuItem
                        onSelect={() =>
                          void run(
                            t("admin.boardDetail.member.ownerDone"),
                            () =>
                              adminApi.transferOwner(board.id, member.userId),
                          )
                        }
                      >
                        {t("admin.boardDetail.member.makeOwner")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="text-(--agent-tone-danger) focus:text-(--agent-tone-danger)"
                        onSelect={() =>
                          void run(
                            t("admin.boardDetail.member.removeDone"),
                            () =>
                              adminApi.removeBoardMember(board.id, member.id),
                          )
                        }
                      >
                        {t("admin.boardDetail.member.remove")}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Panel>

      <Dialog
        open={addOpen}
        onOpenChange={(next) => (next ? undefined : setAddOpen(false))}
      >
        <DialogContent
          className="max-w-sm"
          data-testid="admin-add-member-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("admin.boardDetail.member.add")}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <Field
              label={t("admin.boardDetail.member.email")}
              error={memberFieldError}
              errorId="admin-add-member-email-error"
              htmlFor="admin-add-member-email"
            >
              <Input
                type="email"
                id="admin-add-member-email"
                ref={emailRef}
                value={newEmail}
                invalid={memberFieldError !== null}
                aria-describedby={
                  memberFieldError === null
                    ? undefined
                    : "admin-add-member-email-error"
                }
                data-testid="admin-add-member-email"
                onChange={(event) => {
                  setAddError(null);
                  setNewEmail(event.target.value);
                }}
              />
            </Field>
            <label className="flex flex-col gap-1 text-ui-label">
              <span className="text-muted-foreground">
                {t("admin.userDetail.col.role")}
              </span>
              <select
                value={newRole}
                data-testid="admin-add-member-role"
                className="h-9 rounded-md border border-input bg-transparent px-2 text-ui-body"
                onChange={(event) => setNewRole(event.target.value)}
              >
                {(["MEMBER", "ADMIN", "VIEWER"] as const).map((role) => (
                  <option key={role} value={role}>
                    {t(roleLabelKey(role))}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <DialogFooter className="gap-2">
            <Button size="sm" variant="ghost" onClick={() => setAddOpen(false)}>
              {t("admin.common.cancel")}
            </Button>
            <Button
              size="sm"
              disabled={adding || memberEmailError !== null}
              data-testid="admin-add-member-submit"
              onClick={() => void addMember()}
            >
              {t("admin.boardDetail.member.add")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Panel data-testid="admin-board-detail-columns">
        <p className="px-3 pt-2.5 text-ui-micro uppercase tracking-wide text-muted-foreground">
          {t("admin.boardDetail.columns")}
        </p>
        <Table maxHeight="22rem">
          <thead>
            <tr>
              <Th>{t("admin.columns.column.title")}</Th>
              <Th>{t("admin.columns.column.position")}</Th>
              <Th>{t("admin.columns.column.wip")}</Th>
              <Th>{t("admin.columns.column.cards")}</Th>
              <Th>{t("admin.columns.column.status")}</Th>
            </tr>
          </thead>
          <tbody>
            {detail.columns.map((column) => (
              <tr key={column.id}>
                <Td label={t("admin.columns.column.title")}>
                  <EntityLink
                    to={withReturnTo(
                      adminCardsHref({ columnId: column.id }),
                      listReturnTo,
                    )}
                    testId={`admin-board-column-cards-${column.id}`}
                    className="font-normal text-foreground"
                  >
                    {column.title}
                  </EntityLink>
                </Td>
                <Td label={t("admin.columns.column.position")}>
                  <NumberCell value={column.position} />
                </Td>
                <Td label={t("admin.columns.column.wip")}>
                  <NumberCell value={column.wipLimit} />
                </Td>
                <Td label={t("admin.columns.column.cards")}>
                  <NumberCell value={column.cardCount} />
                </Td>
                <Td label={t("admin.columns.column.status")}>
                  {column.deletedAt !== null ? (
                    <Badge variant="danger">{t("admin.status.deleted")}</Badge>
                  ) : (
                    <Badge variant="success">{t("admin.status.active")}</Badge>
                  )}
                </Td>
              </tr>
            ))}
            {detail.columns.length === 0 ? (
              <tr>
                <Td
                  colSpan={5}
                  label={t("admin.boardDetail.columns")}
                  className="py-6 text-center text-ui-label text-muted-foreground"
                >
                  {t("admin.boardDetail.columns.empty")}
                </Td>
              </tr>
            ) : null}
          </tbody>
        </Table>
      </Panel>

      {detail.labels.length > 0 ? (
        <Panel
          className="flex flex-wrap items-center gap-1.5 p-3"
          data-testid="admin-board-detail-labels"
        >
          <p className="w-full text-ui-micro uppercase tracking-wide text-muted-foreground">
            {t("admin.boardDetail.labels")}
          </p>
          {detail.labels.map((label) => (
            <Link
              key={label.id}
              to={withReturnTo(
                adminCardsHref({ labelId: label.id }),
                listReturnTo,
              )}
              data-testid={`admin-board-label-cards-${label.id}`}
              className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <LabelChip name={label.name} color={label.color} />
            </Link>
          ))}
        </Panel>
      ) : null}

      <ConfirmDialog
        open={confirmArchive}
        title={t("admin.boards.confirm.archive.title", {
          title: board.title,
        })}
        body={t("admin.boards.confirm.archive.body")}
        confirmLabel={t("admin.boards.action.archive")}
        onConfirm={() => {
          setConfirmArchive(false);
          void run(t("admin.boards.action.archive"), () =>
            adminApi.archiveBoard(board.id),
          );
        }}
        onClose={() => setConfirmArchive(false)}
      />

      <ConfirmDialog
        open={confirmDelete}
        title={t("admin.boards.confirm.delete.title", { title: board.title })}
        body={t("admin.boards.confirm.delete.body", { title: board.title })}
        confirmLabel={t("admin.boards.action.delete")}
        onConfirm={() => {
          setConfirmDelete(false);
          void run(t("admin.boards.action.delete"), () =>
            adminApi.deleteBoard(board.id),
          );
        }}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  );
}
