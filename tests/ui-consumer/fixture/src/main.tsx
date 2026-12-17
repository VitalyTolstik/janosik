import { mountApp } from "@janosik/ui";
import "@janosik/ui/style.css";

void mountApp({
  base: import.meta.env.BASE_URL,
  locale:
    new URLSearchParams(location.search).get("locale") === "ru"
      ? "ru"
      : undefined,
  slots: {
    boardAction: ({ boardId }) => (
      <span aria-hidden data-board={boardId}>
        +
      </span>
    ),
    boardPanel: {
      key: "x-board",
      label: { en: "Board probe", ru: "Проверка доски" },
      roles: ["ADMIN", "MEMBER"],
      load: () => import("./ProbePanel"),
    },
    settingsPage: {
      key: "x-settings",
      label: { en: "Settings probe", ru: "Проверка настроек" },
      roles: ["OWNER"],
      load: () => import("./ProbeSettings"),
    },
    userListPage: {
      key: "x-users",
      label: { en: "Users probe", ru: "Проверка списка пользователей" },
      roles: ["OWNER"],
      load: () => import("./ProbeUserList"),
    },
    userPage: {
      key: "x-user",
      label: { en: "User probe", ru: "Проверка пользователя" },
      roles: ["OWNER", "OPERATOR"],
      load: () => import("./ProbeUser"),
    },
  },
});
