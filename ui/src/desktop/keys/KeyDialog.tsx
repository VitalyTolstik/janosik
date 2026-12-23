import type { CreateUserTokenResponse, UserTokenDto } from "@janosik/shared";
import { KeyRound } from "lucide-react";
import { useState } from "react";

import { api } from "@/api/client";
import { TokenReveal } from "@/components/account/TokenReveal";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useI18n } from "@/i18n";
import { KeyForm } from "./KeyForm";
import { McpSecret } from "./McpSetup";
import type { KeyAction } from "./key-model";
import type { McpProfile } from "./mcp-template";

type Phase =
  { kind: "ready" | "saving" | "error" } | { kind: "reveal"; secret: string };

export function KeyDialog({
  action,
  profile,
  onProfile,
  confirmUrl,
  groupPaused,
  refresh,
  onDismiss,
}: {
  action: KeyAction;
  profile: McpProfile;
  onProfile: (profile: McpProfile) => void;
  confirmUrl: string | null;
  groupPaused: boolean;
  refresh: () => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<Phase>({ kind: "ready" });
  const busy = phase.kind === "saving";
  const reveal = phase.kind === "reveal";
  const title =
    action.kind === "create"
      ? t("account.tokens.createTitle")
      : action.kind === "edit"
        ? t("account.tokens.editTitle")
        : action.kind === "revoke"
          ? t("account.tokens.revokeConfirmTitle")
          : t("account.tokens.replaceTitle", { name: action.token.name });
  const description =
    action.kind === "create"
      ? t("account.tokens.createDescription")
      : action.kind === "edit"
        ? t("desktop.keys.editHint")
        : action.kind === "revoke"
          ? t("desktop.keys.revoke", { name: action.token.name })
          : t("account.tokens.replaceDescription");

  function close() {
    if (!busy) onDismiss();
  }

  async function save(
    request: () => Promise<
      CreateUserTokenResponse | UserTokenDto | { status: "ok" }
    >,
  ) {
    if (busy) return;
    setPhase({ kind: "saving" });
    try {
      const result = await request();
      if ("token" in result) setPhase({ kind: "reveal", secret: result.token });
      else onDismiss();
    } catch {
      setPhase({ kind: "error" });
    } finally {
      // Re-read public metadata even when a write may have lost its response.
      refresh();
    }
  }

  return (
    <WorkspaceDialog
      open
      nested
      icon={KeyRound}
      title={reveal ? t("account.tokens.title") : title}
      subtitle={
        <p className="wrap-anywhere">
          {reveal ? t("desktop.keys.clipboard") : description}
        </p>
      }
      testId="desktop-key-dialog"
      contentClassName="min-w-0 space-y-4"
      dismissOnOutside={false}
      onBeforeLeave={busy ? ({ cancel }) => cancel() : undefined}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      {reveal ? (
        <>
          <McpSecret
            profile={profile}
            onChange={onProfile}
            secret={phase.secret}
          />
          <TokenReveal
            token={phase.secret}
            onDone={close}
            replaced={action.kind === "replace"}
          />
        </>
      ) : (
        <>
          {action.kind === "create" && confirmUrl && (
            <p
              className="rounded-md bg-warning/10 p-3 text-ui-label wrap-anywhere"
              role="note"
              data-testid="desktop-mcp-confirm-address"
            >
              {t("desktop.mcp.confirm", { url: confirmUrl })}
            </p>
          )}
          {action.kind === "create" && groupPaused && (
            <p
              className="rounded-md bg-warning/10 p-3 text-ui-label text-warning"
              role="note"
            >
              {t("desktop.keys.excluded")}
            </p>
          )}
          {phase.kind === "error" && (
            <p role="alert" className="text-ui-body text-danger">
              {t("desktop.keys.unknown")}
            </p>
          )}
          {action.kind === "create" || action.kind === "edit" ? (
            <KeyForm
              token={action.kind === "edit" ? action.token : undefined}
              busy={busy}
              onCancel={close}
              onSave={save}
            />
          ) : (
            <DialogFooter className="flex-wrap">
              <Button
                type="button"
                disabled={busy}
                variant="outline"
                onClick={close}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                disabled={busy}
                variant="destructive"
                data-testid="desktop-key-confirm"
                onClick={() =>
                  void save(() =>
                    action.kind === "revoke"
                      ? api.revokeToken(action.token.id)
                      : api.replaceToken(action.token.id),
                  )
                }
              >
                {t(
                  action.kind === "revoke"
                    ? "account.tokens.revoke"
                    : "account.tokens.replace",
                )}
              </Button>
            </DialogFooter>
          )}
        </>
      )}
    </WorkspaceDialog>
  );
}
