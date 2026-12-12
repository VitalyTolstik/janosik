import type { Lang } from "@/i18n";

type Pair = readonly [ru: string, en: string];

function dictionary(rows: Record<string, Pair>) {
  const entries = new Map<string, Pair>();
  for (const [keys, pair] of Object.entries(rows)) {
    for (const key of keys.split(" ")) entries.set(key, pair);
  }
  return (key: string, lang: Lang) => entries.get(key)?.[lang === "ru" ? 0 : 1];
}

export const actions = dictionary({
  "add_epic create_epic": ["Создание эпика", "Create epic"],
  update_epic: ["Изменение эпика", "Update epic"],
  set_epic_status: ["Изменение статуса эпика", "Change epic status"],
  set_card_epic: ["Назначение эпика карточке", "Assign epic"],
  delete_epic: ["Удаление эпика", "Delete epic"],
  restore_epic: ["Восстановление эпика", "Restore epic"],
  "add_column create_column": ["Создание колонки", "Create column"],
  rename_column: ["Переименование колонки", "Rename column"],
  delete_column: ["Удаление колонки", "Delete column"],
  "archive_column_cards clear_column": [
    "Архивация карточек колонки",
    "Archive column cards",
  ],
  rename_board: ["Переименование доски", "Rename board"],
  archive_board: ["Архивация доски", "Archive board"],
  unarchive_board: ["Возврат доски из архива", "Unarchive board"],
  move_column: ["Перемещение колонки", "Move column"],
  duplicate_column: ["Копирование колонки", "Duplicate column"],
  sort_column: ["Сортировка колонки", "Sort column"],
  set_column_card_order: ["Смена порядка карточек", "Reorder cards"],
  set_column_wip_limit: [
    "Лимит карточек в работе",
    "Set work in progress limit",
  ],
  set_column_accent: ["Цвет колонки", "Change column accent"],
  set_board_column_style: ["Стиль колонок", "Change column style"],
  set_board_workflow: ["Изменение правил процесса", "Update workflow"],
  "add_card create_card": ["Создание карточки", "Create card"],
  update_card: ["Изменение карточки", "Update card"],
  touch_card: ["Обновление версии карточки", "Update card version"],
  delete_card: ["Удаление карточки", "Delete card"],
  archive_card: ["Архивация карточки", "Archive card"],
  unarchive_card: ["Возврат карточки из архива", "Unarchive card"],
  set_card_due_date: ["Изменение срока", "Change due date"],
  set_card_priority: ["Изменение приоритета", "Change priority"],
  "set_card_assign set_card_assignee": [
    "Назначение исполнителя",
    "Assign card",
  ],
  claim_card: ["Резервирование карточки", "Claim card"],
  set_card_task_spec: [
    "Изменение условий приёмки",
    "Update acceptance criteria",
  ],
  add_card_link: ["Связывание карточек", "Link cards"],
  remove_card_link: ["Удаление связи карточек", "Unlink cards"],
  set_card_cover: ["Обложка карточки", "Change card cover"],
  move_card: ["Перенос карточки", "Move card"],
  duplicate_card: ["Копирование карточки", "Duplicate card"],
  restore_card: ["Восстановление карточки", "Restore card"],
  restore_column: ["Восстановление колонки", "Restore column"],
  restore_column_cards: [
    "Восстановление карточек колонки",
    "Restore column cards",
  ],
  restore_checklist: ["Восстановление чек-листа", "Restore checklist"],
  restore_checklist_item: [
    "Восстановление пункта чек-листа",
    "Restore checklist item",
  ],
  set_card_label: ["Изменение меток карточки", "Change card labels"],
  "add_label create_label": ["Создание метки", "Create label"],
  rename_label: ["Переименование метки", "Rename label"],
  set_label_color: ["Цвет метки", "Change label color"],
  delete_label: ["Удаление метки", "Delete label"],
  restore_label: ["Восстановление метки", "Restore label"],
  add_checklist: ["Создание чек-листа", "Add checklist"],
  rename_checklist: ["Переименование чек-листа", "Rename checklist"],
  delete_checklist: ["Удаление чек-листа", "Delete checklist"],
  add_checklist_item: ["Добавление пункта чек-листа", "Add checklist item"],
  set_checklist_item_done: [
    "Отметка пункта чек-листа",
    "Toggle checklist item",
  ],
  rename_checklist_item: [
    "Изменение пункта чек-листа",
    "Rename checklist item",
  ],
  delete_checklist_item: ["Удаление пункта чек-листа", "Delete checklist item"],
  list_boards: ["Список досок", "List boards"],
  get_board: ["Загрузка доски", "Load board"],
  list_deleted_board_items: ["Удалённые объекты доски", "List deleted items"],
  create_board: ["Создание доски", "Create board"],
  delete_board: ["Удаление доски", "Delete board"],
  export_board: ["Экспорт доски", "Export board"],
  import_board: ["Импорт доски", "Import board"],
  get_workflow: ["Правила процесса", "Read workflow"],
  get_epic: ["Загрузка эпика", "Load epic"],
  get_card: ["Загрузка карточки", "Load card"],
  release_card: ["Снятие резерва карточки", "Release card"],
  search_cards: ["Поиск карточек", "Search cards"],
  list_ready_cards: ["Задачи, готовые к работе", "List ready tasks"],
  wait_for_work: ["Ожидание новых задач", "Wait for work"],
  list_labels: ["Список меток", "List labels"],
  list_comments: ["Загрузка комментариев", "Load comments"],
  list_comment_revisions: ["История комментария", "Comment history"],
  add_comment: ["Добавление комментария", "Add comment"],
  delete_comment: ["Удаление комментария", "Delete comment"],
  board_activity: ["История доски", "Board activity"],
  card_activity: ["История карточки", "Card activity"],
  list_attachments: ["Список вложений", "List attachments"],
  upload_attachment: ["Загрузка вложения на сервер", "Upload attachment"],
  download_attachment: ["Скачивание вложения", "Download attachment"],
  delete_attachment: ["Удаление вложения", "Delete attachment"],
  list_agent_sessions: ["Список сессий агентов", "List agent sessions"],
  get_agent_session: ["Сведения о сессии", "Read session"],
  start_session: ["Начало сессии", "Start session"],
  heartbeat: ["Обновление активности агента", "Agent heartbeat"],
  reattach_session: ["Восстановление сессии", "Reattach session"],
  end_session: ["Завершение сессии", "End session"],
  request_approval: ["Запрос согласования", "Request approval"],
  list_approvals: ["Список согласований", "List approvals"],
  get_approval: ["Просмотр согласования", "Read approval"],
  wait_for_decision: ["Ожидание решения", "Wait for decision"],
  cancel_approval: ["Отмена согласования", "Cancel approval"],
  plan_changes: ["Подготовка плана", "Plan changes"],
  apply_plan: ["Применение плана", "Apply plan"],
  list_runs: ["Список запусков", "List runs"],
  get_run: ["Сведения о запуске", "Read run"],
  preview_run_revert: ["Предпросмотр отката", "Preview rollback"],
  list_members: ["Список участников", "List members"],
  invite_member: ["Приглашение участника", "Invite member"],
  update_member: ["Изменение роли участника", "Update member"],
  remove_member: ["Удаление участника", "Remove member"],
  whoami: ["Проверка прав подключения", "Check connection permissions"],
  find_own_logs: ["Поиск собственных логов", "Find own logs"],
  body_read_aborted: ["Чтение запроса прервано", "Request read interrupted"],
  session_close_failed: ["Ошибка закрытия сессии", "Session close failed"],
  configuration_invalid: ["Ошибка настройки", "Configuration error"],
  "request_failed request_handler_crashed": [
    "Ошибка обработки запроса",
    "Request handling failed",
  ],
  "server_error server_failed": ["Ошибка сервера", "Server error"],
  session_open_failed: ["Не удалось начать сессию", "Session startup failed"],
  shutdown_failed: ["Ошибка остановки", "Shutdown failed"],
  stdio_start_failed: ["Не удалось запустить MCP", "MCP startup failed"],
  unhandled_rejection: ["Необработанная ошибка", "Unhandled failure"],
  gateway_listening: ["Шлюз запущен", "Gateway listening"],
  gateway_stopped: ["Шлюз остановлен", "Gateway stopped"],
  gateway_stopping: ["Остановка шлюза", "Gateway stopping"],
  session_closed: ["Сессия закрыта", "Session closed"],
  session_opened: ["Сессия открыта", "Session opened"],
  "shutdown_signal second_signal": [
    "Запрошена остановка",
    "Shutdown requested",
  ],
  stdio_started: ["Локальный MCP запущен", "Local MCP started"],
  stdio_stopped: ["Локальный MCP остановлен", "Local MCP stopped"],
  auth_validation_busy: ["Проверка ключей перегружена", "Key validation busy"],
  auth_validation_cached: [
    "Использован сохранённый результат проверки",
    "Cached validation result",
  ],
  auth_validation_failed: ["Ошибка проверки ключа", "Key validation failed"],
  body_read_busy: [
    "Превышен лимит чтения запросов",
    "Request read limit reached",
  ],
  body_read_timeout: ["Время чтения запроса истекло", "Request body timed out"],
  gateway_force_close: [
    "Шлюз принудительно остановлен",
    "Gateway forced to close",
  ],
  initialize_rate_limited: [
    "Слишком много новых подключений",
    "Too many new connections",
  ],
  origin_rejected: ["Источник подключения отклонён", "Origin rejected"],
  session_limit_reached: ["Достигнут лимит сессий", "Session limit reached"],
  session_token_mismatch: [
    "Ключ не соответствует сессии",
    "Session key mismatch",
  ],
  session_transport_error: [
    "Ошибка связи с сессией",
    "Session transport failed",
  ],
  shared_token_env_ignored: ["Общий ключ проигнорирован", "Shared key ignored"],
  shutdown_drain_timeout: [
    "Остались незавершённые запросы при остановке",
    "Pending requests at shutdown",
  ],
  "tool.unknown": ["Неизвестный инструмент MCP", "Unknown MCP tool"],
  create_share: ["Создание общей ссылки", "Create public link"],
  list_shares: ["Список общих ссылок", "List public links"],
  refresh_share: ["Обновление общей ссылки", "Refresh public link"],
  revoke_share: ["Отзыв общей ссылки", "Revoke public link"],
  update_share: ["Настройка общей ссылки", "Update public link"],
  journal_health: ["Работа хранилища логов", "Log storage health"],
});

export const outcomes = dictionary({
  unsupported_filter: ["Фильтр не поддерживается", "Unsupported filter"],
  scope_denied: ["Недостаточно прав у ключа", "Key scope denied"],
  destructive_denied: [
    "Удаление запрещено для этого ключа",
    "Destructive action blocked",
  ],
  "agent_paused paused": ["Агент на паузе", "Agent paused"],
  agent_session_closed: ["Сессия агента закрыта", "Agent session closed"],
  agent_session_invalid: ["Сессия не подходит", "Invalid agent session"],
  agent_session_stale: ["Сессия давно не обновлялась", "Stale session"],
  agent_session_required: ["Нужна сессия агента", "Agent session required"],
  pat_required: ["Нужен персональный ключ", "Personal key required"],
  pat_forbidden: [
    "Действие недоступно по ключу",
    "Action unavailable with a key",
  ],
  "pat_read_only impersonation_read_only": [
    "Разрешено только чтение",
    "Read-only access",
  ],
  token_revoked: ["Ключ отозван", "Key revoked"],
  token_active: ["Ключ ещё активен", "Key still active"],
  approval_expired: ["Согласование истекло", "Approval expired"],
  "approval_mismatch approval_target_mismatch": [
    "Действие отличается от согласованного",
    "Approval does not match the action",
  ],
  approval_owner_mismatch: [
    "Согласование выдано другому исполнителю",
    "Different approval owner",
  ],
  approval_not_pending: ["Запрос уже обработан", "Approval no longer pending"],
  approval_rejected: ["План отклонён", "Plan rejected"],
  approval_cancelled: ["Согласование отменено", "Approval cancelled"],
  approval_consumed: ["Согласование уже использовано", "Approval already used"],
  "id_conflict client_id_taken": [
    "Идентификатор уже занят",
    "Identifier in use",
  ],
  run_conflict: [
    "После запуска данные изменились",
    "Run conflicts with later changes",
  ],
  "run_expired retention_expired": [
    "Срок хранения истёк",
    "Retention period expired",
  ],
  "restore_target_missing column_deleted": [
    "Место восстановления недоступно",
    "Destination missing",
  ],
  idempotency_conflict: [
    "Изменились параметры повторного запроса",
    "Replay parameters differ",
  ],
  idempotency_in_progress: [
    "Запрос уже выполняется",
    "Request already in progress",
  ],
  ready_poll_capacity: [
    "Достигнут лимит ожидающих запросов",
    "Waiting request limit reached",
  ],
  request_timeout: ["Время запроса истекло", "Request timed out"],
  login_backoff: ["Вход временно ограничен", "Sign-in throttled"],
  current_password_invalid: [
    "Текущий пароль не подошёл",
    "Current password rejected",
  ],
  "oauth_proof_required oauth_proof_invalid": [
    "Вход через провайдера не подтверждён",
    "Provider sign-in unverified",
  ],
  export_in_progress: ["Экспорт уже выполняется", "Export in progress"],
  announcement_email_active_noop: [
    "Рассылка уже активна",
    "Mailing already active",
  ],
  announcement_locale_unsupported: [
    "Язык объявления не поддерживается",
    "Unsupported language",
  ],
  "announcement_source_locale_required announcement_source_translation_required":
    ["Нет исходной версии объявления", "Missing source announcement"],
  "announcement_translation_incomplete announcement_translations_incomplete announcement_translations_required":
    ["Не хватает переводов", "Missing translations"],
  announcement_translation_too_long: [
    "Слишком длинный перевод",
    "Translation too long",
  ],
  announcement_window_invalid: [
    "Некорректный период показа",
    "Invalid display period",
  ],
  ip_not_allowed: ["Сеть вне списка доступа", "Network not allowed"],
  "totp_required totp_proof_required": [
    "Требуется второй фактор",
    "Second factor required",
  ],
  setup_stale: ["Настройка устарела", "Setup expired"],
  public_shares_disabled: [
    "Публичные ссылки отключены",
    "Public links disabled",
  ],
  move_stale: ["Позиция карточки устарела", "Stale card position"],
  link_self: ["Ссылка на ту же карточку", "Self-link"],
  link_pair_exists: ["Связь уже существует", "Link already exists"],
  link_cycle: ["Обнаружена циклическая зависимость", "Circular dependency"],
  link_cap: ["Достигнут лимит связей", "Link limit reached"],
  link_mismatch: ["Связь изменилась", "Link mismatch"],
  board_write_timeout: [
    "Истекло время записи на доску",
    "Board write timed out",
  ],
  starter_cleanup_failed: [
    "Пример удалён не полностью",
    "Example cleanup failed",
  ],
  starter_read_failed: ["Не удалось прочитать пример", "Example read failed"],
  board_read_failed: ["Не удалось загрузить доску", "Board read failed"],
  "invalid_cursor comment_history_gap": [
    "Указатель страницы устарел или неверен",
    "Invalid or stale page cursor",
  ],
  invalid_filter: ["Некорректный фильтр", "Invalid filter"],
  "invalid_range range_not_satisfiable": [
    "Диапазон недоступен",
    "Range unavailable",
  ],
  "attachment_limit snapshot_attachment_limit snapshot_comment_limit": [
    "Достигнут лимит содержимого",
    "Content limit reached",
  ],
  conflict: ["Конфликт данных", "Data conflict"],
  method_not_allowed: ["Метод запроса не поддерживается", "Method not allowed"],
  gone: ["Ресурс больше недоступен", "Resource no longer available"],
  unsupported_media_type: [
    "Тип данных не поддерживается",
    "Unsupported media type",
  ],
  journal_access_denied: [
    "Нет доступа к журналу агента",
    "Agent journal access denied",
  ],
  unknown_write_outcome: [
    "Результат записи неизвестен",
    "Write outcome unknown",
  ],
  "no_change no_op": ["Без изменений", "No changes"],
  mention_not_member: [
    "Упомянутый пользователь не в составе доски",
    "Mention outside the board",
  ],
  "invalid_read_model read_model_required": [
    "Версия формата чтения не подходит",
    "Read model mismatch",
  ],
  reviewer_required: ["Нужен проверяющий", "Reviewer required"],
  role_not_allowed: ["Роль не допускает действие", "Role not permitted"],
  last_admin: ["На доске останется ноль администраторов", "Last administrator"],
  board_lock_set_incomplete: [
    "Неполная блокировка досок",
    "Incomplete board lock set",
  ],
  smtp_disabled: ["Отправка писем отключена", "Email delivery disabled"],
  api_started: ["API запущен", "API started"],
  api_stopped: ["API остановлен", "API stopped"],
  api_start_failed: ["API не запустился", "API failed to start"],
  migrations_started: ["Миграции начались", "Migrations started"],
  migrations_completed: ["Миграции завершены", "Migrations completed"],
  migrations_retry: ["Миграции будут повторены", "Retrying migrations"],
  migrations_failed: [
    "Не удалось применить миграции",
    "Migration attempt failed",
  ],
  indexes_started: ["Началась проверка индексов", "Index checks started"],
  indexes_completed: ["Проверка индексов завершена", "Index checks completed"],
  indexes_failed: ["Не удалось подготовить индексы", "Index setup failed"],
  demo_cleanup_pending: ["Ожидается очистка демо", "Demo cleanup pending"],
  journal_operation_failed: ["Ошибка хранилища логов", "Log storage failure"],
  journal_open_failed: ["Хранилище не открылось", "Log storage failed to open"],
  journal_recovered: ["Хранилище восстановлено", "Log storage recovered"],
  invalid_json: ["Неверный формат JSON", "Invalid JSON"],
  "body_busy auth_busy": ["Шлюз занят", "Gateway busy"],
  "body_timeout body_read_timeout": [
    "Время чтения запроса истекло",
    "Request read timed out",
  ],
  origin_not_allowed: ["Источник не разрешён", "Origin denied"],
  shutting_down: ["Шлюз завершает работу", "Gateway stopping"],
  "bad_session_id session_not_found session_required initialization_required": [
    "Нужна действующая сессия MCP",
    "MCP session required",
  ],
  token_mismatch: ["Ключ не соответствует сессии", "Session key mismatch"],
  batch_not_supported: [
    "Пакет запросов не поддерживается",
    "Batch requests unsupported",
  ],
  auth_unavailable: ["Проверка ключа недоступна", "Key validation unavailable"],
  "server_failed shutdown_failed": [
    "Ошибка процесса MCP",
    "MCP process failure",
  ],
});

export const hints = dictionary({
  version_conflict: [
    "Обновите данные и сравните изменения перед повторной отправкой.",
    "Refresh and compare changes before resubmitting.",
  ],
  workflow_conflict: [
    "Сверьте допустимые переходы и обязательные поля в правилах доски.",
    "Check allowed transitions and required fields in board settings.",
  ],
  limit_exceeded: [
    "Проверьте лимит операции и заполненность целевой колонки.",
    "Check the operation limit and destination column capacity.",
  ],
  "validation_failed bad_request": [
    "Проверьте обязательные поля и формат переданных значений.",
    "Check required fields and value formats.",
  ],
  payload_too_large: [
    "Сравните размер запроса с ограничениями прокси и API.",
    "Compare the request size with proxy and API limits.",
  ],
  unauthorized: [
    "Проверьте срок действия сессии или ключа подключения.",
    "Check whether the session or key has expired.",
  ],
  forbidden: [
    "Проверьте роль, доступ к доске и права ключа.",
    "Check the role, board access and key permissions.",
  ],
  not_found: [
    "Проверьте ссылку и доступ к объекту. По этому ответу нельзя установить, удалён ли он.",
    "Check the link and access. This response does not establish whether the object was deleted.",
  ],
  approval_required: [
    "Откройте запрос в разделе «Агенты» и проверьте, кто может одобрить план.",
    "Open the request in Agents and check who can approve the plan.",
  ],
  rate_limited: [
    "Уменьшите частоту запросов и дождитесь снятия ограничения.",
    "Reduce request frequency and wait for the limit to reset.",
  ],
  board_read_busy: [
    "Все доступные места для чтения заняты. Сократите число параллельных загрузок.",
    "All board read slots are busy. Reduce concurrent loads.",
  ],
  board_read_timeout: [
    "Доска не загрузилась за отведённое время. Проверьте задержки базы и нагрузку.",
    "Board loading exceeded the deadline. Check database latency and load.",
  ],
  service_unavailable: [
    "Проверьте состояние сервиса и подключение к зависимостям.",
    "Check service health and dependency connections.",
  ],
  internal_error: [
    "Сверьте события сервиса за это время по коду поддержки. Перед повтором записи проверьте её результат.",
    "Check service events for this period using the support code. Verify any write before retrying.",
  ],
  oauth_failed: [
    "Проверьте настройки провайдера и адрес возврата.",
    "Check provider settings and the callback address.",
  ],
  transfer_failed: [
    "Передача прервалась. Даже успешный HTTP-статус не подтверждает получение всех данных.",
    "Transfer interrupted. Even a successful HTTP status does not confirm full delivery.",
  ],
  client_disconnected: [
    "Соединение закрылось со стороны клиента. При повторении проверьте сеть и перезагрузки вкладки.",
    "The client closed the connection. For repeated events check connectivity and tab reloads.",
  ],
  slow_consumer: [
    "Клиент не успевал получать обновления. Проверьте переподключение и синхронизацию.",
    "The client fell behind. Check reconnection and synchronization.",
  ],
  stream_capacity: [
    "Достигнут лимит одновременных подключений. Проверьте лишние вкладки.",
    "The concurrent connection limit was reached. Check for extra tabs.",
  ],
  tool_rejected: [
    "Проверьте параметры инструмента, права ключа и связанный ответ API.",
    "Check tool arguments, key permissions and the related API response.",
  ],
  "tool_timeout tool_cancelled": [
    "Проверьте связанный запрос API. Если команда меняла данные, сначала уточните её результат.",
    "Check the related API request. For writes, verify the result first.",
  ],
  unknown_tool: [
    "Сверьте имя инструмента и подключённые наборы MCP.",
    "Check the tool name and enabled MCP toolsets.",
  ],
  network_error: [
    "Проверьте, доступен ли API с сервера MCP.",
    "Check whether the MCP server can reach the API.",
  ],
  job_queued: [
    "Задача принята в очередь. Проверьте запуск по тому же ID.",
    "The job entered the queue. Look for an attempt with the same run ID.",
  ],
  job_started: [
    "Это начало попытки. Итог ищите по ID запуска.",
    "This is the start of an attempt. Look for the result by run ID.",
  ],
  job_retry: [
    "Попытка не удалась. Проверьте следующую попытку с тем же ID запуска.",
    "An attempt failed. Check the next attempt with the same run ID.",
  ],
  job_failed: [
    "Проверьте предыдущие попытки и состояние обработчика очереди.",
    "Check prior attempts and the queue worker.",
  ],
  job_skipped: [
    "Обработчик пропустил задачу. Проверьте, актуальна ли она.",
    "The worker skipped the job. Check whether it is still needed.",
  ],
  job_partial_failure: [
    "Перед повтором проверьте, какие шаги уже выполнены.",
    "Check which steps succeeded before retrying.",
  ],
  dependency_unavailable: [
    "Проверьте доступность зависимости и последующее событие восстановления.",
    "Check the dependency and look for a recovery event.",
  ],
  dependency_recovered: [
    "Связь восстановлена. Проверьте, завершились ли прерванные операции.",
    "The connection recovered. Check whether interrupted operations finished.",
  ],
  gateway_timeout: [
    "Прокси не дождался ответа. Проверьте длительность операции и состояние API.",
    "The proxy timed out waiting for a response. Check API health and operation duration.",
  ],
  gateway_failed: [
    "Проверьте доступность приложения и ответ сервера за прокси.",
    "Check application availability and the upstream response.",
  ],
  asset_missing: [
    "Сверьте версию страницы с развёрнутой сборкой и наличие файлов.",
    "Compare the page version with the deployed build and check its files.",
  ],
  unsupported_filter: [
    "Выберите доступный фильтр или сбросьте его.",
    "Select a supported filter or clear it.",
  ],
  scope_denied: [
    "Проверьте разрешения ключа и список доступных досок.",
    "Check the key’s permissions and allowed boards.",
  ],
  destructive_denied: [
    "Проверьте политику удаления и роль исполнителя.",
    "Check the deletion policy and the caller’s role.",
  ],
  "agent_paused paused": [
    "Проверьте паузу сессии, ключа и всех агентов в настройках.",
    "Check session, key and global agent pauses.",
  ],
  agent_session_closed: [
    "Откройте новую сессию и проверьте состояние задачи.",
    "Start a new session and check the task state.",
  ],
  agent_session_invalid: [
    "Сверьте доску, ключ и сессию подключения.",
    "Check the board, key and connection session.",
  ],
  agent_session_stale: [
    "Восстановите подключение и проверьте резервирование задачи.",
    "Reconnect and check the task lease.",
  ],
  agent_session_required: [
    "Начните сессию на этой доске.",
    "Start a session on this board.",
  ],
  pat_required: [
    "Используйте подключение с персональным ключом.",
    "Use a connection with a personal key.",
  ],
  pat_forbidden: [
    "Откройте приложение и выполните действие с подходящими правами.",
    "Use the app with an authorized account.",
  ],
  "pat_read_only impersonation_read_only": [
    "Переключитесь на учётную запись с правом изменения.",
    "Switch to an account with write access.",
  ],
  token_revoked: [
    "Проверьте активный ключ подключения.",
    "Check which key the connection uses.",
  ],
  token_active: [
    "Проверьте состояние ключа и условия операции.",
    "Check the key state and operation requirements.",
  ],
  approval_expired: [
    "Сверьте текущее состояние и отправьте обновлённый план.",
    "Review the current state and submit an updated plan.",
  ],
  "approval_mismatch approval_target_mismatch": [
    "Сравните цель и параметры с одобренным планом.",
    "Compare the target and parameters with the approved plan.",
  ],
  approval_owner_mismatch: [
    "Проверьте, какая сессия и какой ключ запрашивали согласование.",
    "Check the session and key that requested approval.",
  ],
  approval_not_pending: [
    "Обновите список согласований и проверьте решение.",
    "Refresh approvals and check the decision.",
  ],
  approval_rejected: [
    "Посмотрите решение и уточните план перед новой отправкой.",
    "Review the decision before resubmitting a revised plan.",
  ],
  approval_cancelled: [
    "Проверьте, нужно ли ещё выполнять действие.",
    "Check whether the action is still needed.",
  ],
  approval_consumed: [
    "Проверьте результат предыдущего запуска.",
    "Check the previous run’s result.",
  ],
  "id_conflict client_id_taken": [
    "Проверьте, не создан ли объект предыдущим запросом.",
    "Check whether an earlier request created the object.",
  ],
  run_conflict: [
    "Посмотрите конфликты отката и сверяйте версии перед изменениями.",
    "Review rollback conflicts and compare versions before making changes.",
  ],
  "run_expired retention_expired": [
    "Проверьте период хранения и доступные резервные копии.",
    "Check retention and available backups.",
  ],
  "restore_target_missing column_deleted": [
    "Проверьте, есть ли исходная колонка на доске.",
    "Check whether the original column is available.",
  ],
  idempotency_conflict: [
    "Сверьте исходную команду и её результат перед новой отправкой.",
    "Compare the original command and its result before resubmitting.",
  ],
  idempotency_in_progress: [
    "Дождитесь результата первой попытки.",
    "Wait for the first attempt to finish.",
  ],
  ready_poll_capacity: [
    "Сократите параллельные ожидания и проверьте интервал повтора.",
    "Reduce concurrent waits and check the retry delay.",
  ],
  request_timeout: [
    "Проверьте, успели ли сохраниться изменения, прежде чем повторять запрос.",
    "Check whether changes were saved before retrying.",
  ],
  login_backoff: [
    "Дождитесь окончания паузы перед новой попыткой входа.",
    "Wait for the sign-in delay to expire.",
  ],
  current_password_invalid: [
    "Проверьте текущий пароль в форме аккаунта.",
    "Check the current password in account settings.",
  ],
  "oauth_proof_required oauth_proof_invalid": [
    "Пройдите подтверждение заново в той же вкладке.",
    "Repeat verification in the same tab.",
  ],
  export_in_progress: [
    "Проверьте состояние текущей выгрузки.",
    "Check the current export.",
  ],
  announcement_email_active_noop: [
    "Проверьте текущую рассылку перед новой отправкой.",
    "Review the active mailing before sending again.",
  ],
  announcement_locale_unsupported: [
    "Выберите доступный язык объявления.",
    "Select a supported announcement language.",
  ],
  "announcement_source_locale_required announcement_source_translation_required":
    ["Укажите исходный язык и текст.", "Provide the source language and text."],
  "announcement_translation_incomplete announcement_translations_incomplete announcement_translations_required":
    [
      "Проверьте языки и незаполненные поля объявления.",
      "Check announcement languages and incomplete fields.",
    ],
  announcement_translation_too_long: [
    "Сократите текст до лимита формы.",
    "Shorten the translation to fit the form.",
  ],
  announcement_window_invalid: [
    "Сверьте даты начала и окончания.",
    "Check the start and end dates.",
  ],
  ip_not_allowed: [
    "Проверьте разрешённые сети мастер-панели.",
    "Review the master panel network allowlist.",
  ],
  "totp_required totp_proof_required": [
    "Завершите подтверждение входа в приложении.",
    "Complete the authentication challenge in the app.",
  ],
  setup_stale: ["Начните настройку заново.", "Restart setup."],
  public_shares_disabled: [
    "Проверьте правила общего доступа инстанса.",
    "Check the instance sharing policy.",
  ],
  move_stale: [
    "Обновите колонку и выберите новое место.",
    "Refresh the column and choose the position again.",
  ],
  link_self: ["Выберите другую карточку.", "Choose another card."],
  link_pair_exists: [
    "Проверьте существующую связь в обеих карточках.",
    "Check the existing link on both cards.",
  ],
  link_cycle: [
    "Проверьте цепочку блокирующих карточек.",
    "Check the chain of blocking cards.",
  ],
  link_cap: [
    "Проверьте количество связей каждой карточки.",
    "Check the number of links on each card.",
  ],
  link_mismatch: [
    "Обновите обе карточки и проверьте связь.",
    "Refresh both cards and verify the link.",
  ],
  board_write_timeout: [
    "Сначала обновите доску и проверьте результат команды.",
    "Refresh the board and check the command outcome first.",
  ],
  starter_cleanup_failed: [
    "Проверьте список досок перед повторным созданием.",
    "Check the board list before creating the example again.",
  ],
  starter_read_failed: [
    "Проверьте доступность выбранного шаблона.",
    "Check that the selected template is available.",
  ],
  board_read_failed: [
    "Проверьте доступность базы и соседние ошибки чтения.",
    "Check database availability and nearby read failures.",
  ],
  "invalid_cursor comment_history_gap": [
    "Загрузите список заново с первой страницы.",
    "Reload the list starting at the first page.",
  ],
  invalid_filter: [
    "Сбросьте фильтр и проверьте его параметры.",
    "Reset the filter and check its parameters.",
  ],
  "invalid_range range_not_satisfiable": [
    "Проверьте границы запрошенного диапазона.",
    "Check the requested range.",
  ],
  "attachment_limit snapshot_attachment_limit snapshot_comment_limit": [
    "Сверьте объём вложений и комментариев с лимитами операции.",
    "Check attachment and comment limits for this operation.",
  ],
  conflict: [
    "Проверьте текущее состояние объекта и последнюю операцию.",
    "Review the current object state and latest action.",
  ],
  method_not_allowed: [
    "Сверьте метод с контрактом API.",
    "Check the method against the API contract.",
  ],
  gone: ["Запросите актуальную ссылку.", "Request a current link."],
  unsupported_media_type: [
    "Проверьте формат и тип отправленных данных.",
    "Check the format and media type of the submitted data.",
  ],
  journal_access_denied: [
    "Проверьте разрешение на чтение собственных логов у ключа и сессию подключения.",
    "Check the key’s own-log permission and connection session.",
  ],
  unknown_write_outcome: [
    "Сначала проверьте историю и ID команды. Повторная отправка может создать дубликат.",
    "Check the history and command ID first. Resending may create a duplicate.",
  ],
  "no_change no_op": [
    "Сверьте запрошенное и текущее состояние.",
    "Compare the requested state with the current one.",
  ],
  mention_not_member: [
    "Проверьте список участников.",
    "Check the board member list.",
  ],
  "invalid_read_model read_model_required": [
    "Обновите клиент и сверьте версию API.",
    "Refresh the client and verify the API version.",
  ],
  reviewer_required: [
    "Передайте результат на проверку.",
    "Hand the result to a reviewer.",
  ],
  role_not_allowed: [
    "Проверьте роль участника и правила перехода.",
    "Check the member’s role and transition rules.",
  ],
  last_admin: [
    "Назначьте другого администратора до смены роли.",
    "Appoint another administrator before changing roles.",
  ],
  board_lock_set_incomplete: [
    "Проверьте связанные доски и состояние команды.",
    "Check related boards and the command state.",
  ],
  smtp_disabled: [
    "Проверьте настройки почтового сервера.",
    "Check the mail server settings.",
  ],
  api_start_failed: [
    "Проверьте конфигурацию, подключение к базе и последние миграции.",
    "Check configuration, database connectivity and recent migrations.",
  ],
  migrations_retry: [
    "Проверьте результат следующей попытки.",
    "Check the next attempt.",
  ],
  migrations_failed: [
    "Проверьте подключение к базе и результат следующей попытки.",
    "Check the database connection and the next attempt.",
  ],
  indexes_failed: [
    "Проверьте состояние миграций и права на изменение базы.",
    "Check migration status and database permissions.",
  ],
  demo_cleanup_pending: [
    "Дождитесь завершения очистки.",
    "Wait for cleanup to finish.",
  ],
  journal_operation_failed: [
    "Проверьте свободное место, права записи и журнал процесса.",
    "Check disk space, write permissions and service logs.",
  ],
  journal_open_failed: [
    "Проверьте подключение тома и права доступа.",
    "Check volume mounts and access permissions.",
  ],
  invalid_json: [
    "Проверьте тело запроса и его кодировку.",
    "Check the request format and encoding.",
  ],
  "body_busy auth_busy": [
    "Сократите параллельные подключения и повторите позже.",
    "Reduce concurrent connections and retry later.",
  ],
  "body_timeout body_read_timeout": [
    "Проверьте размер запроса и скорость соединения.",
    "Check the request size and connection speed.",
  ],
  origin_not_allowed: [
    "Сверьте источник подключения с настройками шлюза.",
    "Check the origin against gateway settings.",
  ],
  shutting_down: [
    "Проверьте доступность после перезапуска.",
    "Check readiness after restart.",
  ],
  "bad_session_id session_not_found session_required initialization_required": [
    "Повторно подключите клиент к шлюзу MCP.",
    "Reconnect the client to the MCP gateway.",
  ],
  token_mismatch: [
    "Сверьте, с каким ключом открыта сессия.",
    "Check which key opened this session.",
  ],
  batch_not_supported: [
    "Отправляйте по одному запросу MCP.",
    "Send one MCP request at a time.",
  ],
  auth_unavailable: [
    "Проверьте связь шлюза с API.",
    "Check the gateway connection to the API.",
  ],
  "server_failed shutdown_failed": [
    "Проверьте запуск шлюза и незавершённые запросы.",
    "Check the gateway startup and pending requests.",
  ],
});

export const events = dictionary({
  "browser.react": [
    "Не удалось отрисовать интерфейс. Сверьте версию приложения и повторите последнее действие после обновления страницы.",
    "Rendering failed. Check the app version and try the last action again after refreshing.",
  ],
  "browser.route": [
    "Проверьте переход по ссылке и наличие ошибок загрузки раздела.",
    "Check navigation and section loading errors.",
  ],
  "browser.chunk": [
    "Проверьте доступность файлов текущей сборки и обновите вкладку.",
    "Check the current build files and reload the tab.",
  ],
  "browser.network browser.unavailable": [
    "Проверьте подключение и доступность API. Для отложенного события ориентируйтесь на время сбоя.",
    "Check connectivity and API availability. For delayed reports use the incident time.",
  ],
  "browser.timeout": [
    "Браузер не дождался ответа. Перед повтором проверьте, сохранились ли изменения.",
    "The browser timed out. Check whether changes were saved before retrying.",
  ],
  "browser.local_storage": [
    "Проверьте свободное место и доступ к хранилищу. Сохраните локальные изменения перед очисткой.",
    "Check free space and storage permission. Preserve local changes before clearing data.",
  ],
  "browser.startup": [
    "Проверьте доступность приложения и файлы сборки на момент запуска.",
    "Check availability and build files at startup time.",
  ],
  "browser.pwa_registration browser.pwa_update browser.pwa_precache": [
    "Проверьте сеть и версию приложения. Пока файлы не загружены, автономный режим может быть недоступен.",
    "Check connectivity and the app version. Offline mode may be unavailable until files download.",
  ],
  "journal.dropped": [
    "Часть событий не попала в журнал. Это не означает потерю данных на доске. Проверьте доступность хранилища и нагрузку.",
    "Some diagnostic records were lost. This does not imply board data loss. Check collector availability and load.",
  ],
  "auth_failed auth_validation_failed auth_validation_cached session_token_mismatch":
    [
      "Проверьте ключ подключения, срок действия и привязку к сессии MCP.",
      "Check the connection key, expiry and MCP session binding.",
    ],
  "session_limit_reached initialize_rate_limited auth_validation_busy body_read_busy":
    [
      "Проверьте активные сессии MCP и частоту новых подключений.",
      "Check active MCP sessions and the connection rate.",
    ],
  origin_rejected: [
    "Сверьте адрес клиента со списком разрешённых источников MCP.",
    "Compare the client origin with the MCP allowlist.",
  ],
  "gateway_force_close shutdown_drain_timeout session_transport_error session_open_failed":
    [
      "Проверьте состояние шлюза MCP и результат незавершённых запросов.",
      "Check MCP gateway health and the outcome of pending requests.",
    ],
});

export const labels = dictionary({
  get: ["Чтение", "Read"],
  post: ["Отправка", "Submit"],
  "patch put": ["Изменение", "Update"],
  delete: ["Удаление", "Delete"],
  head: ["Проверка заголовков", "Check headers"],
  options: ["Проверка возможностей", "Check capabilities"],
  other: ["Запрос", "Request"],
  session: ["Сессии агентов", "Agent sessions"],
  activity: ["История", "Activity"],
  presence: ["Присутствие на доске", "Board presence"],
  agent_policy: ["Правила для агентов", "Agent policy"],
  agents: ["Агенты", "Agents"],
  plans: ["Планы изменений", "Change plans"],
  approvals: ["Согласования", "Approvals"],
  runs: ["Запуски", "Runs"],
  members: ["Участники", "Members"],
  invites: ["Приглашения", "Invitations"],
  tokens: ["Ключи API", "API keys"],
  users: ["Профиль", "Profile"],
  avatar: ["Аватар", "Avatar"],
  inbox: ["Уведомления", "Notifications"],
  notification_settings: ["Настройки уведомлений", "Notification settings"],
  announcements: ["Объявления", "Announcements"],
  exports: ["Экспорт", "Exports"],
  health: ["Состояние сервиса", "Service health"],
  "admin.auth": ["Вход в мастер-панель", "Admin sign-in"],
  "admin.access": ["Управление доступом", "Access management"],
  "admin.accounts": ["Учётные записи", "Accounts"],
  "admin.mail": ["Настройки почты", "Email settings"],
  "admin.settings": ["Настройки инстанса", "Instance settings"],
  "admin.security": ["Безопасность", "Security"],
  "admin.traffic": ["Трафик и лимиты", "Traffic and limits"],
  "admin.demo": ["Демо-запуск", "Demo runner"],
  "admin.observability": ["Наблюдаемость", "Observability"],
  "admin.audit": ["Аудит и команды", "Audit and commands"],
  "admin.maintenance": ["Обслуживание", "Maintenance"],
  "admin.search": ["Поиск в мастер-панели", "Admin search"],
  "admin.cards": ["Карточки в мастер-панели", "Admin cards"],
  "admin.boards": ["Доски в мастер-панели", "Admin boards"],
  "admin.comments": ["Модерация комментариев", "Comment moderation"],
  "admin.shares": ["Публичный доступ", "Public access"],
  "admin.attachments": ["Вложения в мастер-панели", "Admin attachments"],
  ready: ["Готовые задачи", "Ready tasks"],
  commands: ["Команды доски", "Board commands"],
  board_search: ["Поиск на доске", "Board search"],
  board_summary: ["Сводка доски", "Board summary"],
  deleted: ["Удалённые объекты", "Deleted items"],
  labels: ["Метки", "Labels"],
  http: ["Запрос API", "API request"],
  diagnostics: ["Диагностика", "Diagnostics"],
  service: ["Служебное событие", "Service event"],
  "status.ok": ["Ответ получен", "Response received"],
  "status.created": ["Объект создан", "Created"],
  "status.accepted": ["Запрос принят в обработку", "Accepted for processing"],
  "status.empty": [
    "Выполнено без данных в ответе",
    "Completed without a response body",
  ],
  "status.fresh": ["Данные не изменились", "Not modified"],
  "status.redirect": ["Перенаправление", "Redirected"],
  "status.debug": ["Отладочная запись", "Debug record"],
  "status.info": ["Событие зарегистрировано", "Event recorded"],
  "status.warn": ["Требуется проверка", "Needs review"],
  "status.error": ["Сбой операции", "Operation failed"],
  "status.unknown": ["Результат не распознан", "Unrecognized result"],
  "tip.unknown": [
    "Точная причина не записана. Сверьте коды в технических данных и связанные события.",
    "No specific cause was recorded. Check the technical codes and related events.",
  ],
  "tip.legacy": [
    "Объект поиска и причина в этой записи не сохранены. Проверьте доску и способ поиска карточки.",
    "The lookup target and reason were not recorded. Check the board and how the card was requested.",
  ],
  "tip.debug": [
    "Служебная запись для сверки этапов операции.",
    "Use this diagnostic record to check the sequence of events.",
  ],
  "tip.ok": [
    "Сервер ответил на запрос. Результат фоновой работы проверяйте отдельно.",
    "The server responded. Check background work separately.",
  ],
  "tip.fresh": [
    "Клиент может использовать сохранённую версию.",
    "The client may reuse its cached version.",
  ],
  "tip.accepted": [
    "Обработка может продолжаться. Проверьте следующие события запуска.",
    "Processing may continue. Check subsequent run events.",
  ],
  "tip.redirect": [
    "Проверьте результат следующего запроса.",
    "Check the outcome of the next request.",
  ],
  "lookup.key_as_id": ["Ключ передан вместо ID", "Key sent as ID"],
  "lookup.id_not_found": ["Нет совпадения по ID", "No match for this ID"],
  "lookup.invalid_key": ["Неверный формат ключа", "Invalid key format"],
  "lookup.key_not_found": ["Нет совпадения по ключу", "No match for this key"],
  "why.key_as_id": [
    "Сервер искал карточку по внутреннему ID. Переданное значение выглядит как короткий ключ. Совпадений по ID на этой доске нет.",
    "The server looked up an internal ID. The value looks like a short key. No ID matched on this board.",
  ],
  "why.key_not_found": [
    "На выбранной доске не нашлось доступной карточки с таким ключом.",
    "No available card matched that key on the selected board.",
  ],
  "why.id_not_found": [
    "На выбранной доске не нашлось доступной карточки с таким ID.",
    "No available card matched that ID on the selected board.",
  ],
  "why.invalid_key": [
    "Поиск остановлен до обращения к базе. Значение не прошло проверку формата ключа.",
    "The key format check failed before the card lookup ran.",
  ],
  "next.key_as_id": [
    "Найдите карточку по ключу и передайте полученный ID. В MCP сначала вызовите janosik_search_cards, затем janosik_get_card с найденным cardId.",
    "Look up the key and pass the returned ID. In MCP, call janosik_search_cards first, then janosik_get_card with that cardId.",
  ],
  "next.key_not_found next.id_not_found": [
    "Сверьте доску и ссылку на карточку. Проверьте, не изменился ли её статус.",
    "Check the board, card link and current card status.",
  ],
  "next.invalid_key": [
    "Скопируйте ключ из заголовка карточки вместе с префиксом и номером.",
    "Copy the full key from the card header, including the prefix and number.",
  ],
  next: ["Что проверить", "What to check"],
  boardId: ["ID доски", "Board ID"],
  key: ["Ключ карточки", "Card key"],
  id: ["ID карточки", "Card ID"],
  actor: ["Кто обратился", "Caller"],
  agent: ["Агент по ключу API", "API key agent"],
  human: ["Пользователь", "User"],
  anonymous: ["Без авторизации", "Unauthenticated"],
  admin: ["Администратор", "Administrator"],
  retryAfter: ["Пауза перед повтором, с", "Retry delay in seconds"],
  batchRejected: [
    "Пакет отклонён целиком. Эта попытка не внесла изменений.",
    "The entire batch was rejected. This attempt made no changes.",
  ],
  batchUnknown: [
    "Итог пакета не подтверждён. Сначала проверьте состояние доски и историю запуска.",
    "The batch outcome is unconfirmed. Check the board and run history before retrying.",
  ],
  batchAccepted: [
    "API подтвердил обработку пакета целиком.",
    "The API confirmed that the entire batch was processed.",
  ],
  expectedVersion: ["Ожидалась версия карточки", "Expected card version"],
  batchSize: ["Команд в пакете", "Commands in batch"],
  cardId: ["ID карточки", "Card ID"],
  section: ["Раздел", "Section"],
  "section.board": ["Доска", "Board"],
  "section.account": ["Аккаунт", "Account"],
  "section.admin": ["Мастер-панель", "Admin console"],
  "section.share": ["Публичная доска", "Public board"],
  "section.auth": ["Вход и регистрация", "Sign-in and registration"],
  "section.app": ["Приложение", "App"],
  currentVersion: ["Версия на сервере", "Server version"],
  limit: ["Лимит", "Limit"],
  current: ["Текущее значение", "Current value"],
  card: ["Поиск карточки", "Card lookup"],
  byKey: ["Поиск карточки по ключу", "Find card by key"],
  byId: ["Чтение карточки по ID", "Read card by ID"],
  cardsList: ["Карточки доски", "Board cards"],
  technical: ["Технические данные", "Technical details"],
  attempt: ["Номер попытки", "Attempt"],
  maxAttempts: ["Всего попыток", "Attempt limit"],
  unavailableHelp: [
    "Проверьте состояние сервиса логов, место на диске и журнал его процесса.",
    "Check the log service, free disk space and its process logs.",
  ],
  cursorHelp: [
    "Страница устарела. Обновите результаты с начала.",
    "This page expired. Reload results from the beginning.",
  ],
  missingHelp: [
    "Более старые файлы вытесняются при ротации. При сбое доставки часть событий могла не сохраниться.",
    "Rotation replaces older files. Delivery failures can also leave gaps.",
  ],
  gap: [
    "Речь о записях диагностики. Это не означает, что изменения на доске потеряны.",
    "These counts concern diagnostic records. They do not imply lost board changes.",
  ],
  byCommand: ["Искать по ID команды", "Find by command ID"],
  byRun: ["Искать по ID запуска", "Find by run ID"],
  "fault.write": [
    "Не удалось записать последние события. Проверьте свободное место и права на каталог журнала.",
    "Recent events could not be written. Check disk space and permissions on the log directory.",
  ],
  "fault.read": [
    "Ошибка чтения журнала. Обновите результаты.",
    "Log read failed. Refresh the results.",
  ],
  "fault.retention": [
    "Сервис не подтвердил изменение размера файлов. Проверьте текущий лимит в хранилище.",
    "File size change not confirmed. Check the current limit in storage.",
  ],
  "fault.proxy_starting": [
    "Приём событий прокси запускается.",
    "Proxy event intake is starting.",
  ],
  "fault.proxy_address": [
    "Сервис не принимает события прокси. Проверьте сетевое подключение хранилища.",
    "Proxy event intake is unavailable. Check the collector network.",
  ],
  incompleteLinks: [
    "Показаны не все связанные ответы API. Журнал ищет до восьми ответов на страницу. Остальные можно проверить по ID запроса в деталях MCP.",
    "Some API responses are missing. Up to eight are loaded per page. Look up individual request IDs in the MCP details.",
  ],
  incomplete: [
    "Часть старых файлов без индекса. Поиск по коду поддержки остаётся доступен.",
    "Some old files lack an index. Support code lookup remains available.",
  ],
  initial: [
    "Первая ошибка в загруженных записях",
    "First error in loaded records",
  ],
  latest: ["Последняя запись", "Latest event"],
  retry: ["Повторные попытки", "Retry events"],
  byScope: [
    "Совпадение ID не доказывает, что запросы относятся к одной сессии.",
    "Matching IDs alone do not prove requests belong to one session.",
  ],
});
