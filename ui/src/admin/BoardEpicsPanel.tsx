import { useId, useRef, useState } from "react";
import type { AdminBoardEpicRowDto } from "@janosik/shared";
import { ApiError } from "@/api/client";
import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { adminApi } from "./admin-client";
import { useAdminT } from "./admin-i18n";
import { NumberCell } from "./cells";
import { Badge, ConfirmDialog, Panel, Table, Td, Th } from "./ui";

export function BoardEpicsPanel({
  boardId,
  epics,
  canCleanUp,
  onReload,
}: {
  boardId: string;
  epics: AdminBoardEpicRowDto[];
  canCleanUp: boolean;
  onReload: () => void;
}) {
  const t = useAdminT();
  const toast = useToast();
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [candidate, setCandidate] = useState<AdminBoardEpicRowDto | null>(null);
  const [busy, setBusy] = useState(false);

  async function cleanUp(epic: AdminBoardEpicRowDto) {
    setBusy(true);
    try {
      await adminApi.sendBoardCommand(boardId, {
        action: {
          type: "DELETE_EPIC",
          boardId,
          epicId: epic.id,
          at: Date.now(),
        },
      });
      toast.success(t("admin.boardDetail.epics.deleted"));
      returnFocus.current = heading.current;
      onReload();
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.status === 409 || error.status === 404)
      ) {
        toast.error(t("admin.boardDetail.epics.changed"));
        returnFocus.current = heading.current;
        onReload();
      } else {
        toast.error(t("admin.common.actionFailed"));
      }
    } finally {
      setBusy(false);
      setCandidate(null);
    }
  }

  const labels = {
    title: t("admin.boardDetail.epics.name"),
    status: t("admin.boardDetail.epics.status"),
    owner: t("admin.boardDetail.owner"),
    cards: t("admin.boardDetail.count.cards"),
    progress: t("admin.boardDetail.epics.progress"),
    health: t("admin.boardDetail.epics.health"),
  };
  return (
    <Panel
      aria-labelledby={titleId}
      className="min-w-0"
      data-testid="admin-board-detail-epics"
    >
      <h2
        ref={heading}
        id={titleId}
        tabIndex={-1}
        className="px-3 py-2.5 text-ui-label font-semibold"
      >
        {t("admin.boardDetail.count.epics")}
      </h2>
      {epics.length === 0 ? (
        <p className="px-3 pb-3 text-ui-label text-muted-foreground">
          {t("admin.boardDetail.epics.none")}
        </p>
      ) : (
        <Table className="admin-epics-table">
          <thead>
            <tr>
              <Th>{labels.title}</Th>
              <Th>{labels.status}</Th>
              <Th>{labels.owner}</Th>
              <Th>{labels.cards}</Th>
              <Th>{labels.progress}</Th>
              <Th>{labels.health}</Th>
              {canCleanUp ? <Th>{t("admin.common.actions")}</Th> : null}
            </tr>
          </thead>
          <tbody>
            {epics.map((epic) => (
              <tr key={epic.id}>
                <Td
                  label={labels.title}
                  className="max-w-72 whitespace-normal break-words font-medium"
                >
                  {epic.title}
                </Td>
                <Td label={labels.status}>
                  {t(
                    epic.status === "active"
                      ? "admin.status.active"
                      : "admin.boardDetail.epics.completed",
                  )}
                </Td>
                <Td label={labels.owner}>{epic.ownerEmail ?? "—"}</Td>
                <Td label={labels.cards}>
                  <NumberCell value={epic.cardCount} />
                </Td>
                <Td label={labels.progress} className="tabular-nums">
                  {t("admin.boardDetail.epics.progressValue", {
                    done: epic.done,
                    total: epic.total,
                    open: epic.open,
                  })}
                </Td>
                <Td label={labels.health}>
                  <Badge variant={epic.health === "ok" ? "success" : "warning"}>
                    {t(`admin.boardDetail.epics.health.${epic.health}`)}
                  </Badge>
                </Td>
                {canCleanUp ? (
                  <Td
                    label={
                      epic.health === "empty"
                        ? t("admin.common.actions")
                        : undefined
                    }
                    className={
                      epic.health === "empty"
                        ? undefined
                        : "admin-epics-no-action"
                    }
                  >
                    {epic.health === "empty" ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="my-1 max-lg:min-h-11"
                        onClick={(event) => {
                          returnFocus.current = event.currentTarget;
                          setCandidate(epic);
                        }}
                      >
                        {t("admin.boardDetail.epics.cleanUp")}
                      </Button>
                    ) : null}
                  </Td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <ConfirmDialog
        open={candidate !== null}
        title={t("admin.boardDetail.epics.confirmTitle", {
          title: candidate?.title ?? "",
        })}
        body={t("admin.boardDetail.epics.confirmBody")}
        confirmLabel={t("admin.common.delete")}
        busy={busy}
        onClose={() => setCandidate(null)}
        onConfirm={() => {
          if (candidate && !busy) void cleanUp(candidate);
        }}
        returnFocusRef={returnFocus}
      />
    </Panel>
  );
}
