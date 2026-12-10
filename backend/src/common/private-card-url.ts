import { privateCardPath } from "@janosik/shared";

import { env } from "@/config/env";
import { appBasePath } from "./ui-base";

export function privateCardUrl(
  boardId: string,
  cardId: string,
  issueKey?: string | null,
  commentId?: string,
): string {
  const origin = env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  const url = new URL(
    origin +
      appBasePath() +
      privateCardPath(boardId, cardId, issueKey ?? undefined),
  );
  if (commentId !== undefined) url.searchParams.set("comment", commentId);
  return url.href;
}
