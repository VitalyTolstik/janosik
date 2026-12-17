import { useI18n } from "@/i18n";
import { useBoardAccess, useBoardIdentity } from "@/store/BoardContext";

import { useSlots } from "./slots";

/** Re-evaluate the active membership on every server role or archive change. */
export function useBoardExtension() {
  const { boardAction: Icon, boardPanel } = useSlots();
  const { id, archived } = useBoardIdentity();
  const { role, extensionAccess, extensionBridge } = useBoardAccess();
  const { lang } = useI18n();
  if (
    !extensionAccess ||
    !id ||
    archived ||
    !role ||
    !boardPanel?.roles.includes(role)
  )
    return;
  return {
    Icon,
    checking: extensionAccess === "checking",
    Page: boardPanel.Page,
    key: boardPanel.key,
    label: boardPanel.label[lang],
    props: { boardId: id, role, locale: lang, ...extensionBridge },
  };
}
