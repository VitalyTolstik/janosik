import { useMemo } from "react";

import type { SettingsPageProps } from "@/extensions/contract";
import { useSlots } from "@/extensions/slots";
import { useI18n } from "@/i18n";
import { useAdminAuth } from "./AdminAuthContext";
import { adminApi } from "./admin-client";

function bindRequest(
  key: `x-${string}`,
  id: string,
  role: SettingsPageProps["role"],
): SettingsPageProps["request"] {
  return (input) => adminApi.requestExtension(key, input, { id, role });
}

/** Use the master session, never a board membership or a URL-supplied role. */
export function useAdminPages() {
  const { settingsPage, userListPage, userPage } = useSlots();
  const { admin } = useAdminAuth();
  const { lang } = useI18n();
  const id = admin?.id;
  const role = admin?.role;
  return useMemo(
    () => ({
      settings:
        id && role && settingsPage?.roles.includes(role)
          ? {
              ...settingsPage,
              label: settingsPage.label[lang],
              props: {
                locale: lang,
                role,
                request: bindRequest(settingsPage.key, id, role),
              },
            }
          : undefined,
      userList:
        id && role && userListPage?.roles.includes(role)
          ? {
              Page: userListPage.Page,
              guardKey: JSON.stringify([userListPage.key, id, role]),
              props: {
                locale: lang,
                role,
                request: bindRequest(userListPage.key, id, role),
              },
            }
          : undefined,
      user:
        id && role && userPage?.roles.includes(role)
          ? {
              ...userPage,
              label: userPage.label[lang],
              props: {
                locale: lang,
                role,
                request: bindRequest(userPage.key, id, role),
              },
            }
          : undefined,
    }),
    [id, lang, role, settingsPage, userListPage, userPage],
  );
}
