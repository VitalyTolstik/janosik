export const controlCopy = {
  en: {
    settings: "Profile settings",
    system: "System",
    window: "Window and notifications",
    background: "Keep Janosik in the tray when closing the window",
    fallback:
      "No tray is available. Closing the window minimizes it to the taskbar.",
    notifications: "System notifications while the window is inactive",
    private: "Until you quit. Message contents stay hidden.",
    denied: "System alerts are unavailable. You can still read your inbox.",
    paused: "Agents paused",
    pauseFailed: "Could not pause agents.",
    failure:
      "Some edits could not be saved. Check free space and review your changes before retrying.",
    recovery: "Recovered drafts",
    unreadableCopy:
      "An earlier draft copy could not be read. It was kept. You can still quit after saving your current edits.",
    earlierDraftsRetained:
      "An earlier editor-drafts.json is damaged. It was kept in the previous profile folder; new drafts will be saved in the current profile.",
    hint: "Copy the text back into the editor. Nothing is submitted automatically.",
    discard: "Discard this copy",
    title: "Card title",
    description: "Description",
    comment: "Unsent comment",
    commentEdit: "Unsent comment edit (open Edit on the comment to resume)",
    minimize: "Minimize",
    hide: "Hide in tray",
    quit: "Save and quit",
    retry: "Retry",
  },
  ru: {
    settings: "Настройки профиля",
    system: "Системная",
    window: "Окно и уведомления",
    background: "Оставлять Janosik в трее при закрытии окна",
    fallback: "Трей недоступен. При закрытии окно свернётся на панель задач.",
    notifications: "Системные уведомления, когда окно неактивно",
    private: "До выхода из приложения. Текст сообщений скрыт.",
    denied: "Системные уведомления недоступны. События остаются во входящих.",
    paused: "Агенты приостановлены",
    pauseFailed: "Не удалось приостановить агентов.",
    failure:
      "Часть правок не сохранена. Проверьте свободное место и свои изменения перед повторной попыткой.",
    recovery: "Восстановленные черновики",
    unreadableCopy:
      "Не удалось прочитать старую копию черновиков. Она сохранена. Сохраните текущие изменения, чтобы выйти.",
    earlierDraftsRetained:
      "Старый файл editor-drafts.json повреждён. Он остался в папке предыдущего профиля; новые черновики сохраняются в текущем профиле.",
    hint: "Скопируйте текст в редактор. Приложение не отправляет черновики автоматически.",
    discard: "Удалить эту копию",
    title: "Заголовок карточки",
    description: "Описание",
    comment: "Неотправленный комментарий",
    commentEdit:
      "Неотправленная правка (откройте редактирование комментария, чтобы продолжить)",
    minimize: "Свернуть",
    hide: "Скрыть в трей",
    quit: "Сохранить и выйти",
    retry: "Повторить",
  },
} as const;
