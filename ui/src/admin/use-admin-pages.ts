import { useSlots } from "@/extensions/slots";
import { useI18n } from "@/i18n";
import { useAdminAuth } from "./AdminAuthContext";

/** Use the master session, never a board membership or a URL-supplied role. */
export function useAdminPages() {
  const { settingsPage, userPage } = useSlots();
  const { admin } = useAdminAuth();
  const { lang } = useI18n();
  const role = admin?.role;
  return {
    settings:
      role && settingsPage?.roles.includes(role)
        ? {
            ...settingsPage,
            label: settingsPage.label[lang],
            props: { locale: lang, role },
          }
        : undefined,
    user:
      role && userPage?.roles.includes(role)
        ? {
            ...userPage,
            label: userPage.label[lang],
            props: { locale: lang, role },
          }
        : undefined,
  };
}
