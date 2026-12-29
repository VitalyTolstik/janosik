import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { useBoardState } from "@/store/BoardContext";
import { DesktopKeys } from "../keys/DesktopKeys";
import { AgentActivity } from "./AgentActivity";

export function DesktopAgents({ boardId }: { boardId?: string }) {
  const { t } = useI18n();
  const { boards } = useBoardState();
  const board = boards.find((entry) => entry.id === boardId);
  const [search] = useSearchParams();
  const attention = search.get("section") === "attention";
  const approval = attention ? search.get("approval") : null;
  const [tab, setTab] = useState<"keys" | "work">(attention ? "work" : "keys");
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <nav
        className="flex shrink-0 flex-wrap gap-2 border-b px-4 py-2"
        aria-label={t("agents.title")}
      >
        <Button
          size="sm"
          variant={tab === "keys" ? "default" : "ghost"}
          aria-pressed={tab === "keys"}
          onClick={() => setTab("keys")}
        >
          {t("account.tokens.title")}
        </Button>
        {boardId && (
          <Button
            size="sm"
            variant={tab === "work" ? "default" : "ghost"}
            aria-pressed={tab === "work"}
            onClick={() => setTab("work")}
          >
            {t("desktop.agentWork.title")}
          </Button>
        )}
      </nav>
      {tab === "work" && boardId ? (
        <AgentActivity
          key={boardId}
          boardId={boardId}
          board={board}
          initialApproval={approval}
        />
      ) : (
        <DesktopKeys />
      )}
    </div>
  );
}
