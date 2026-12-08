import { useEffect, useState } from "react";
import { type BoardSummary, type UserTokenDto } from "@janosik/shared";

import { api } from "@/api/client";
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
  const [token, setToken] = useState<UserTokenDto | null>(null);
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (tokenId === null) {
      setLoaded(true);
      return;
    }
    let alive = true;
    void Promise.all([api.listTokens(), api.listBoards()])
      .then(([tokens, boardRows]) => {
        if (!alive) return;
        setBoards(boardRows);
        setToken(tokens.find((entry) => entry.id === tokenId) ?? null);
        setLoaded(true);
      })
      .catch(() => {
        if (alive) setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [tokenId]);

  if (!loaded) {
    return (
      <section className="space-y-4" data-testid="token-edit-view" aria-busy>
        <Skeleton width={180} height={16} />
        <Skeleton width="100%" height={36} />
        <Skeleton width="100%" height={36} />
      </section>
    );
  }

  if (token === null) {
    return (
      <section className="space-y-4" data-testid="token-edit-view">
        <p className="text-ui-body text-danger">
          {t("account.tokens.editRevoked")}
        </p>
        <div className="flex justify-end">
          <Button type="button" variant="outline" onClick={onDone}>
            {t("common.cancel")}
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section className="space-y-4" data-testid="token-edit-view">
      <TokenEditForm
        token={token}
        boards={boards}
        onClose={onDone}
        onSaved={onDone}
      />
    </section>
  );
}
