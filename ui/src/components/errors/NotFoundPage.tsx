import { Archive } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { ServiceFallback } from "@/components/errors/ServiceFallback";
import { useI18n } from "@/i18n";
import { routes } from "@/routes";
import { useBoard } from "@/store/BoardContext";

interface NotFoundPageProps {
  /**
   * `board` when a board id in the URL is not in the account's list; `page`
   * for any other unknown URL. Both render the same screen with a different
   * headline.
   */
  variant?: "page" | "board";
}

/**
 * In-app 404. Shown for an unknown URL and for a board id that does not exist
 * (or is not the caller's), instead of silently redirecting to another board —
 * which used to hide typos and stale links. The card motif ties it to the
 * product: the page "left the board".
 */
export function NotFoundPage({ variant = "page" }: NotFoundPageProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { boards } = useBoard();

  const goToBoards = () => {
    const first = boards.find((board) => !board.archivedAt);
    navigate(first ? routes.board(first.id) : routes.home, { replace: true });
  };

  const title =
    variant === "board" ? t("notFound.board.title") : t("notFound.page.title");
  const lead =
    variant === "board" ? t("notFound.board.lead") : t("notFound.page.lead");

  return (
    <ServiceFallback
      appearance="service-fallback-missing"
      title={title}
      hint={lead}
      testId="app-not-found"
      retryTestId="not-found-back"
      actionLabel={t("notFound.back")}
      actionIcon={Archive}
      onRetry={goToBoards}
      failure={{ kind: "missing" }}
      illustration={
        <div className="service-fallback-board-art" aria-hidden="true">
          <div className="service-fallback-board-outline" />
          <div className="service-fallback-board-preview">
            <span />
            <span />
            <span />
          </div>
          <div className="service-fallback-board-signal font-mono text-lg font-bold">
            404
          </div>
        </div>
      }
    />
  );
}
