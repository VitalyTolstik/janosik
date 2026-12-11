import { SupportCode } from "@/components/errors/SupportDiagnostics";
import { failureRequestId } from "@/utils/failure-diagnostics";
import { useEffect, useState } from "react";
import { type BoardSummary, type UserTokenDto } from "@janosik/shared";

import { api } from "@/api/client";
import { RecoveryNotice } from "@/components/errors/RecoveryNotice";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n";
import { TokenEditForm } from "./TokenEditForm";

/**
 * Nested edit view for one personal API key (RP-08). The form itself is the
 * shared `TokenEditForm`; this wrapper resolves the URL key id to the stored
 * token (and the caller's boards) so a cold deep link and Back behave like
 * any other nested view. A key that vanished in the meantime shows the
 * revoked-key notice instead of an empty form.
 */
export function TokenEditView({
  tokenId,
  onDone,
}: {
  tokenId: string | null;
  /** Leave the nested form (Back to the key list). */
  onDone: () => void;
}) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    id: string;
    attempt: number;
    requestId?: string;
    data: { token: UserTokenDto | null; boards: BoardSummary[] } | null;
  } | null>(null);

  useEffect(() => {
    if (tokenId === null) return;
    let alive = true;
    void Promise.all([api.listTokens(), api.listBoards()])
      .then(([tokens, boardRows]) => {
        if (!alive) return;
        setResult({
          id: tokenId,
          attempt,
          data: {
            token: tokens.find((entry) => entry.id === tokenId) ?? null,
            boards: boardRows,
          },
        });
      })
      .catch((cause: unknown) => {
        if (alive)
          setResult({
            id: tokenId,
            attempt,
            data: null,
            requestId: failureRequestId(cause),
          });
      });
    return () => {
      alive = false;
    };
  }, [attempt, tokenId]);

  if (
    tokenId !== null &&
    (result?.id !== tokenId || result.attempt !== attempt)
  ) {
    return (
      <section className="space-y-4" data-testid="token-edit-view" aria-busy>
        <Skeleton width={180} height={16} />
        <Skeleton width="100%" height={36} />
        <Skeleton width="100%" height={36} />
      </section>
    );
  }

  if (tokenId !== null && result?.data === null) {
    return (
      <section data-testid="token-edit-view">
        <RecoveryNotice
          kind="connection"
          testId="token-edit-load-failed"
          title={t("recovery.tokenLoad")}
          detail={t("recovery.tokenLoadHint")}
          actions={
            <>
              <Button
                type="button"
                onClick={() => setAttempt((value) => value + 1)}
              >
                {t("sync.retry")}
              </Button>
              <Button type="button" variant="outline" onClick={onDone}>
                {t("common.cancel")}
              </Button>
            </>
          }
        >
          <SupportCode requestId={result.requestId} />
        </RecoveryNotice>
      </section>
    );
  }

  const token = tokenId === null ? null : (result?.data?.token ?? null);

  if (token === null) {
    return (
      <section data-testid="token-edit-view">
        <RecoveryNotice
          kind="missing"
          title={t("account.tokens.editRevoked")}
          actions={
            <Button type="button" variant="outline" onClick={onDone}>
              {t("common.cancel")}
            </Button>
          }
        />
      </section>
    );
  }

  return (
    <section className="space-y-4" data-testid="token-edit-view">
      <TokenEditForm
        token={token}
        boards={result?.data?.boards ?? []}
        onClose={onDone}
        onSaved={onDone}
      />
    </section>
  );
}
