import { useEffect } from "react";
import { cardIssueKeyNumber, type Board } from "@janosik/shared";

import { api, isApiEnabled } from "@/api/client";
import { useBoardActions } from "@/store/BoardContext";

export function useCardKeyDetail(board: Board | undefined, query: string) {
  const { loadCardDetail } = useBoardActions();
  const issueKey = query.trim().toUpperCase();
  const boardId = board?.id;
  const exact = cardIssueKeyNumber(issueKey) !== null;
  const loaded =
    exact &&
    Object.values(board?.cards ?? {}).some(
      (card) => card.issueKey === issueKey,
    );
  useEffect(() => {
    if (!isApiEnabled() || !boardId || !exact || loaded) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void api
        .resolveBoardCardIssueKey(boardId, issueKey)
        .then(({ cardId }) => {
          if (!cancelled) return loadCardDetail(boardId, cardId);
        })
        .catch(() => undefined);
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [boardId, exact, issueKey, loaded, loadCardDetail]);
}
