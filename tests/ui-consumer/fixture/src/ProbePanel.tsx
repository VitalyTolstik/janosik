import { useState } from "react";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { BoardSlotProps } from "@janosik/ui";

export default function ProbePanel({ boardId, role, locale }: BoardSlotProps) {
  const [clicks, setClicks] = useState(0);
  const { pathname } = useLocation();
  const { i18n } = useTranslation();
  return (
    <button data-testid="probe-panel" onClick={() => setClicks(clicks + 1)}>
      {[boardId, role, locale, i18n.language, pathname, clicks].join("|")}
    </button>
  );
}
