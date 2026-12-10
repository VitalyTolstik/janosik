import { useMemo } from "react";
import type { Board } from "@janosik/shared";

import { useCardKeyDetail } from "@/hooks/use-card-key-detail";
import { suggestLinkTargets } from "@/utils/links";

export function useLinkTargets(
  board: Board | undefined,
  cardId: string,
  query: string,
) {
  useCardKeyDetail(board, query);
  return useMemo(
    () => suggestLinkTargets(board?.cards ?? {}, cardId, query),
    [board?.cards, cardId, query],
  );
}
