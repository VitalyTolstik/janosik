import type { CreateUserTokenResponse, UserTokenDto } from "@janosik/shared";
import { useRef, useState } from "react";

import { api } from "@/api/client";
import { TokenReveal } from "@/components/account/TokenReveal";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { KeyForm } from "./KeyForm";
import type { KeyAction } from "./key-model";

type Phase =
  | { kind: "ready" | "saving" | "error" }
  | { kind: "closed"; revealed?: boolean }
  | { kind: "reveal"; secret: string };

export function KeyDialog({
  action,
  groupPaused,
  refresh,
  onDismiss,
}: {
  action: KeyAction;
  groupPaused: boolean;
  refresh: () => void;
  onDismiss: (restoreFocus: boolean) => void;
}) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<Phase>({ kind: "ready" });
  const busy = phase.kind === "saving";
  const opener = useRef<HTMLElement | null>(null);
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

  // Remove the plaintext even while the dialog is animating out. A write
  // returning a one-time credential must finish before the user can dismiss it.
  function close() {
    if (!busy) setPhase({ kind: "closed", revealed: phase.kind === "reveal" });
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
      setPhase(
        "token" in result
          ? { kind: "reveal", secret: result.token }
          : { kind: "closed" },
      );
    } catch {
      setPhase({ kind: "error" });
    } finally {
      // Re-read public metadata even when a write may have lost its response.
      refresh();
    }
  }

  return (
    <Dialog
      open={phase.kind !== "closed"}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogContent
        className="overflow-y-auto"
        hideClose={busy}
        onOpenAutoFocus={() => {
          if (document.activeElement instanceof HTMLElement)
            opener.current = document.activeElement;
        }}
        onCloseAutoFocus={(event) => {
          const fallback =
            !opener.current?.isConnected || opener.current.matches(":disabled");
          if (fallback) event.preventDefault();
          onDismiss(fallback);
        }}
        onPointerDownOutside={(event) => {
          if (phase.kind === "reveal" || busy) event.preventDefault();
        }}
      >
        {phase.kind === "reveal" ||
        (phase.kind === "closed" && phase.revealed) ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("account.tokens.title")}</DialogTitle>
              <DialogDescription>
                {t("desktop.keys.clipboard")}
              </DialogDescription>
            </DialogHeader>
            <TokenReveal
              token={phase.kind === "reveal" ? phase.secret : ""}
              onDone={close}
              replaced={action.kind === "replace"}
            />
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="wrap-anywhere">{title}</DialogTitle>
              <DialogDescription className="wrap-anywhere">
                {description}
              </DialogDescription>
            </DialogHeader>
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
              <DialogFooter>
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
      </DialogContent>
    </Dialog>
  );
}
