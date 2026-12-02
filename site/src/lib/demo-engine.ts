import type { Lang } from "../i18n/ui";

export type DemoView = "board" | "calendar" | "table" | "watch";
export type DemoBackground = "flat" | "paper" | "dots" | "grid" | "concentric";
export type DemoColumnStyle =
  "signature" | "rail" | "left" | "wash" | "glow" | "band";
export type DemoPriority =
  "blocker" | "highest" | "high" | "medium" | "low" | "lowest";
export type DemoCommentKind =
  "note" | "status" | "question" | "blocker" | "evidence" | "handoff";
export type DemoActorType = "human" | "agent" | "admin";

export interface DemoMember {
  id: string;
  name: string;
  handle: string;
  role: "ADMIN" | "MEMBER" | "VIEWER";
  kind: "human" | "agent";
  tokenName?: string;
  initials: string;
  color: string;
  online: boolean;
}

export interface DemoLabel {
  id: string;
  name: string;
  color: "brand" | "teal" | "orange" | "red" | "green" | "indigo";
}

export interface DemoChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface DemoComment {
  id: string;
  authorId: string;
  actorType: DemoActorType;
  tokenName?: string;
  kind: DemoCommentKind;
  text: string;
  mentionName?: string;
  atLabel: string;
  edited?: boolean;
  revisions?: { rev: number; summary: string; atLabel: string }[];
}

export interface DemoHistoryEntry {
  id: string;
  actorType: DemoActorType;
  actorName: string;
  tokenName?: string;
  summary: string;
  diff?: string;
  atLabel: string;
}

export interface DemoCard {
  id: string;
  issueKey: string;
  title: string;
  description: string;
  priority: DemoPriority;
  labelIds: string[];
  cover?: string;
  dueDay?: number;
  assigneeId?: string;
  claimedBy?: string;
  claimToken?: string;
  claimMinutesLeft?: number;
  epicId?: string;
  blocks: string[];
  blockedBy: string[];
  checklists: DemoChecklistItem[];
  acceptanceCriteria: string[];
  definitionOfDone: string[];
  comments: DemoComment[];
  history: DemoHistoryEntry[];
  attachmentCount: number;
  version: number;
}

export interface DemoEpic {
  id: string;
  key: string;
  title: string;
  description: string;
  status: "active" | "completed";
  color: "brand" | "teal";
  ownerId: string;
  cardIds: string[];
}

export interface DemoColumn {
  id: string;
  title: string;
  wipLimit?: number;
  accent?: string;
  cardIds: string[];
}

export interface DemoApproval {
  id: string;
  planHash: string;
  title: string;
  risk: "destructive" | "policy";
  tokenName: string;
  sessionName: string;
  targetCardId: string;
  targetCardKey: string;
  status: "pending" | "approved" | "rejected" | "consumed";
  commandSummary: string;
  ttlMinutes: number;
}

export interface DemoAgentSession {
  id: string;
  name: string;
  tokenName: string;
  model: string;
  status: "active" | "idle" | "waiting_approval" | "paused";
  currentCardKey?: string;
  heartbeatSecondsAgo: number;
}

export interface DemoAgentRun {
  id: string;
  kind: "batch" | "plan" | "destructive";
  tokenName: string;
  sessionName: string;
  status: "applied" | "reverted";
  summary: string;
  seq: number;
  revertCardId?: string;
  revertFromColId?: string;
  revertToColId?: string;
}

export interface DemoInboxItem {
  id: string;
  category: "mentions" | "approvals" | "invitations" | "system";
  title: string;
  body: string;
  cardId?: string;
  approvalId?: string;
  unread: boolean;
  atLabel: string;
}

export interface DemoWatchEntry {
  id: string;
  seq: number;
  actorType: DemoActorType;
  actorName: string;
  tokenName?: string;
  summary: string;
  diff?: string;
  cardKey?: string;
  atLabel: string;
}

export interface DemoCommandLogEntry {
  endpoint: string;
  status: string;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
}

export interface DemoBoardSnapshot {
  columns: DemoColumn[];
  cards: Record<string, DemoCard>;
  epics: DemoEpic[];
  workflowEnabled: boolean;
  seq: number;
  nextCardNumber: number;
}

export interface DemoUndoStep {
  label: string;
  before: DemoBoardSnapshot;
  after: DemoBoardSnapshot;
}

export interface DemoActionResult {
  ok: boolean;
  code?: "wip" | "workflow" | "agent_paused" | "approval_required" | "invalid";
  message: string;
}

export interface DemoFilter {
  query: string;
  onlyBlocked: boolean;
  onlyClaimed: boolean;
  epicId: string | null;
}

export interface DemoState {
  lang: Lang;
  view: DemoView;
  compact: boolean;
  background: DemoBackground;
  columnStyle: DemoColumnStyle;
  workflowEnabled: boolean;
  agentsPaused: boolean;
  seq: number;
  nextCardNumber: number;
  columns: DemoColumn[];
  cards: Record<string, DemoCard>;
  labels: DemoLabel[];
  epics: DemoEpic[];
  members: DemoMember[];
  approvals: DemoApproval[];
  sessions: DemoAgentSession[];
  runs: DemoAgentRun[];
  inbox: DemoInboxItem[];
  watchFeed: DemoWatchEntry[];
  lastCommand: DemoCommandLogEntry;
  undoStack: DemoUndoStep[];
  redoStack: DemoUndoStep[];
  bulkMode: boolean;
  selectedCardIds: string[];
  filter: DemoFilter;
  agentStepIndex: number;
  epicExpanded: boolean;
}

function cloneSnapshot(state: DemoState): DemoBoardSnapshot {
  return structuredClone({
    columns: state.columns,
    cards: state.cards,
    epics: state.epics,
    workflowEnabled: state.workflowEnabled,
    seq: state.seq,
    nextCardNumber: state.nextCardNumber,
  });
}

function applySnapshot(state: DemoState, snap: DemoBoardSnapshot): void {
  const copy = structuredClone(snap);
  state.columns = copy.columns;
  state.cards = copy.cards;
  state.epics = copy.epics;
  state.workflowEnabled = copy.workflowEnabled;
  state.seq = copy.seq;
  state.nextCardNumber = copy.nextCardNumber;
}

function pushUndo(
  state: DemoState,
  label: string,
  before: DemoBoardSnapshot,
): void {
  state.undoStack = [
    ...state.undoStack.slice(-49),
    { label, before, after: cloneSnapshot(state) },
  ];
  state.redoStack = [];
}

export function createInitialDemoState(lang: Lang): DemoState {
  const ru = lang === "ru";

  const members: DemoMember[] = [
    {
      id: "m_vital",
      name: ru ? "Виталий" : "Vitali",
      handle: "@vital",
      role: "ADMIN",
      kind: "human",
      initials: "VT",
      color: "#2563eb",
      online: true,
    },
    {
      id: "m_mira",
      name: ru ? "Мира" : "Mira",
      handle: "@mira",
      role: "MEMBER",
      kind: "human",
      initials: "MK",
      color: "#059669",
      online: true,
    },
    {
      id: "m_codex",
      name: "codex-worker",
      handle: "@codex-worker",
      role: "MEMBER",
      kind: "agent",
      tokenName: "codex-worker-pat",
      initials: "CX",
      color: "#0284c7",
      online: true,
    },
    {
      id: "m_reviewer",
      name: "ci-reviewer",
      handle: "@ci-reviewer",
      role: "MEMBER",
      kind: "agent",
      tokenName: "ci-reviewer-pat",
      initials: "CR",
      color: "#d97706",
      online: false,
    },
  ];

  const labels: DemoLabel[] = [
    {
      id: "lbl_agent",
      name: ru ? "Агенты / MCP" : "Agents / MCP",
      color: "brand",
    },
    { id: "lbl_api", name: "API v1", color: "teal" },
    { id: "lbl_ui", name: "UI / UX", color: "indigo" },
    { id: "lbl_sec", name: ru ? "Безопасность" : "Security", color: "red" },
    { id: "lbl_perf", name: ru ? "Масштаб" : "Scale", color: "green" },
  ];

  const cards: Record<string, DemoCard> = {
    card_1: {
      id: "card_1",
      issueKey: "JC-001",
      title: ru
        ? "Стриминговый шлюз MCP HTTP для роя"
        : "Shared MCP Streamable HTTP gateway",
      description: ru
        ? "Один процесс janosik-mcp-http обслуживает до 500 агентских сессий с привязкой токена и heartbeat."
        : "Serve hundreds of agent sessions from one janosik-mcp-http process with per-key SHA-256 binding and SSE keep-alives.",
      priority: "highest",
      labelIds: ["lbl_agent", "lbl_perf"],
      cover: "ocean",
      dueDay: 12,
      assigneeId: "m_vital",
      epicId: "epic_1",
      blocks: ["card_4"],
      blockedBy: [],
      checklists: [
        {
          id: "chk_1",
          text: ru
            ? "Привязка jnk_ токена к сессии"
            : "Bind jnk_ key per session",
          done: true,
        },
        {
          id: "chk_2",
          text: ru
            ? "Лимит тела init и graceful drain"
            : "Init body cap & graceful drain",
          done: true,
        },
        {
          id: "chk_3",
          text: ru
            ? "Нагрузочный прогон на 500 сессий"
            : "500-session load verification",
          done: true,
        },
      ],
      acceptanceCriteria: [
        ru
          ? "Потребление < 2 GiB при 500 сессиях"
          : "Stay under 2 GiB RSS at 500 sessions",
        ru
          ? "Отклонять чужой Bearer token с 403"
          : "Reject mismatched Bearer token with 403",
      ],
      definitionOfDone: [
        ru ? "Все 87 MCP-инструментов доступны" : "All 87 MCP tools registered",
        ru ? "Проверены /health и /ready" : "/health and /ready probes green",
      ],
      comments: [
        {
          id: "cmt_1",
          authorId: "m_codex",
          actorType: "agent",
          tokenName: "codex-worker-pat",
          kind: "evidence",
          text: ru
            ? "Прогон 500 HTTP-сессий прошёл, утечек SSE-карт после 20 MiB нет."
            : "500-session HTTP smoke passed with zero retained SSE stream maps after 20 MiB.",
          atLabel: ru ? "14 мин назад" : "14m ago",
        },
      ],
      history: [
        {
          id: "h_1",
          actorType: "agent",
          actorName: "codex-worker",
          tokenName: "codex-worker-pat",
          summary: ru ? "Переместил в «Проверка»" : "Moved to Review",
          diff: ru ? "В работе → Проверка" : "In Progress → Review",
          atLabel: ru ? "14 мин назад" : "14m ago",
        },
      ],
      attachmentCount: 2,
      version: 4,
    },
    card_2: {
      id: "card_2",
      issueKey: "JC-002",
      title: ru
        ? "Рельсовые правила переходов и матрица"
        : "Workflow rail editor & condition gates",
      description: ru
        ? "ADMIN задаёт допустимые переходы между колонками, роли и обязательные условия карточки (исполнитель, срок, описание, чек-листы)."
        : "Let board admins enforce column transitions by role and card conditions, with a live coverage matrix and drag-lock reasons.",
      priority: "high",
      labelIds: ["lbl_ui", "lbl_sec"],
      cover: "brand",
      dueDay: 14,
      assigneeId: "m_mira",
      claimedBy: "m_codex",
      claimToken: "codex-worker-pat",
      claimMinutesLeft: 12,
      blocks: [],
      blockedBy: [],
      checklists: [
        {
          id: "chk_4",
          text: ru
            ? "Инспектор условий перехода"
            : "Transition condition inspector",
          done: true,
        },
        {
          id: "chk_5",
          text: ru
            ? "Запрещённые цели в DnD и меню"
            : "Disabled DnD targets with reason",
          done: false,
        },
      ],
      acceptanceCriteria: [
        ru
          ? "409 workflow при обходе через API"
          : "API returns 409 workflow on invalid move",
      ],
      definitionOfDone: [
        ru
          ? "Покрытие unit + Playwright mobile"
          : "Unit + mobile Playwright specs passing",
      ],
      comments: [
        {
          id: "cmt_2",
          authorId: "m_mira",
          actorType: "human",
          kind: "handoff",
          mentionName: "codex-worker",
          text: ru
            ? "@codex-worker проверь условие requireChecklistsDone для колонки Готово."
            : "@codex-worker please verify requireChecklistsDone before moving to Done.",
          atLabel: ru ? "8 мин назад" : "8m ago",
          edited: true,
          revisions: [
            {
              rev: 1,
              summary: ru
                ? "Добавила черновик проверки условий"
                : "Added initial condition check note",
              atLabel: ru ? "22 мин назад" : "22m ago",
            },
            {
              rev: 2,
              summary: ru
                ? "Уточнила имя условия requireChecklistsDone"
                : "Specified requireChecklistsDone condition",
              atLabel: ru ? "8 мин назад" : "8m ago",
            },
          ],
        },
      ],
      history: [
        {
          id: "h_2",
          actorType: "agent",
          actorName: "codex-worker",
          tokenName: "codex-worker-pat",
          summary: ru
            ? "Зарезервировал карточку на 15 мин"
            : "Claimed card for 15m lease",
          atLabel: ru ? "3 мин назад" : "3m ago",
        },
      ],
      attachmentCount: 1,
      version: 6,
    },
    card_3: {
      id: "card_3",
      issueKey: "JC-003",
      title: ru
        ? "Очередь подтверждений и откат Runs"
        : "Approval queue & conflict-checked run revert",
      description: ru
        ? "Любая деструктивная операция агента требует подтверждения по planHash. При откате запуска сервер проверяет предысторию и конфликты."
        : "Destructive agent plans pause with 409 approval_required and a canonical planHash; admins approve or safely revert runs in one click.",
      priority: "blocker",
      labelIds: ["lbl_agent", "lbl_sec"],
      cover: "sunset",
      dueDay: 10,
      assigneeId: "m_vital",
      epicId: "epic_1",
      blocks: [],
      blockedBy: [],
      checklists: [
        {
          id: "chk_6",
          text: ru
            ? "Проверка planHash на сервере"
            : "Canonical planHash verification",
          done: true,
        },
        {
          id: "chk_7",
          text: ru
            ? "Предпросмотр конфликтов отката"
            : "Dry-run revert conflict preview",
          done: false,
        },
      ],
      acceptanceCriteria: [
        ru
          ? "PAT не может подтвердить свой запрос"
          : "API key cannot approve its own plan",
      ],
      definitionOfDone: [
        ru
          ? "Аудит и preimages для ADMIN"
          : "Preimage diff visible to board ADMIN",
      ],
      comments: [
        {
          id: "cmt_3",
          authorId: "m_codex",
          actorType: "agent",
          tokenName: "codex-worker-pat",
          kind: "status",
          text: ru
            ? "Ожидает подтверждения удаления устаревшей карточки JC-006 в Agent Control."
            : "Waiting on human approval for destructive cleanup plan on JC-006.",
          atLabel: ru ? "2 мин назад" : "2m ago",
        },
      ],
      history: [
        {
          id: "h_3",
          actorType: "human",
          actorName: ru ? "Виталий" : "Vitali",
          summary: ru ? "Назначил приоритет Блокер" : "Set priority to Blocker",
          diff: ru ? "Высокий → Блокер" : "High → Blocker",
          atLabel: ru ? "28 мин назад" : "28m ago",
        },
      ],
      attachmentCount: 0,
      version: 5,
    },
    card_4: {
      id: "card_4",
      issueKey: "JC-004",
      title: ru
        ? "Персональный Inbox и SSE-уведомления"
        : "Personal Inbox with @mentions & SSE",
      description: ru
        ? "Единая лента упоминаний, приглашений, апрувов и системных событий с живыми счётчиками по /users/me/events."
        : "Dedicated /inbox page and header bell preview covering Mentions, Invitations, Approvals, and System alerts over /users/me/events.",
      priority: "medium",
      labelIds: ["lbl_ui", "lbl_api"],
      dueDay: 18,
      assigneeId: undefined,
      epicId: "epic_1",
      blocks: [],
      blockedBy: ["card_1"],
      checklists: [
        {
          id: "chk_8",
          text: ru
            ? "Игнор @упоминаний внутри code-блоков"
            : "Ignore @mentions inside fenced code",
          done: false,
        },
      ],
      acceptanceCriteria: [
        ru
          ? "Отмена прочтения и Read all по вкладкам"
          : "Unread undo & scoped mark-all-read",
      ],
      definitionOfDone: [
        ru
          ? "Отправка транзакционного письма при инвайте"
          : "Transactional invite email wired",
      ],
      comments: [],
      history: [
        {
          id: "h_4",
          actorType: "human",
          actorName: ru ? "Мира" : "Mira",
          summary: ru
            ? "Связала зависимость от JC-001"
            : "Linked as blocked by JC-001",
          atLabel: ru ? "1 ч назад" : "1h ago",
        },
      ],
      attachmentCount: 0,
      version: 2,
    },
    card_5: {
      id: "card_5",
      issueKey: "JC-005",
      title: ru
        ? "Read Model v1: быстрый старт доски 10k"
        : "Read Model v1 & 1,000-card column window",
      description: ru
        ? "Summary + keyset-страницы карточек с ETag/304, gzip/Brotli и LRU-кешем агрегатов на бэкенде."
        : "Summary + cursor-paged card hydration with ETag/304, Brotli compression, and LRU aggregate cache.",
      priority: "high",
      labelIds: ["lbl_perf", "lbl_api"],
      cover: "forest",
      dueDay: 16,
      assigneeId: "m_vital",
      epicId: "epic_1",
      blocks: [],
      blockedBy: [],
      checklists: [
        {
          id: "chk_9",
          text: ru
            ? "Партиционирование лога команд по месяцам"
            : "Monthly partitioned Command log",
          done: true,
        },
        {
          id: "chk_10",
          text: ru
            ? "Откат инверсии через batch preimage"
            : "Batch preimage read for undo",
          done: true,
        },
      ],
      acceptanceCriteria: [
        ru
          ? "5×1000 доска открывается быстрее 1 с"
          : "5×1000 board opens in < 1s",
      ],
      definitionOfDone: [
        ru
          ? "Пройден 304 ETag контракт"
          : "ETag 304 conditional reads verified",
      ],
      comments: [],
      history: [
        {
          id: "h_5",
          actorType: "human",
          actorName: ru ? "Виталий" : "Vitali",
          summary: ru
            ? "Закрыл все пункты чек-листа"
            : "Completed all checklist items",
          atLabel: ru ? "2 ч назад" : "2h ago",
        },
      ],
      attachmentCount: 1,
      version: 7,
    },
    card_6: {
      id: "card_6",
      issueKey: "JC-006",
      title: ru
        ? "Устаревший черновик локального режима"
        : "Legacy local-only draft fixture",
      description: ru
        ? "Кандидат на удаление после одобрения плана очистки в Agent Control."
        : "Stale fixture card queued for removal via Agent Control destructive approval.",
      priority: "low",
      labelIds: ["lbl_ui"],
      dueDay: undefined,
      assigneeId: "m_mira",
      blocks: [],
      blockedBy: [],
      checklists: [],
      acceptanceCriteria: [],
      definitionOfDone: [],
      comments: [],
      history: [
        {
          id: "h_6",
          actorType: "human",
          actorName: ru ? "Мира" : "Mira",
          summary: ru
            ? "Создала карточку в Backlog"
            : "Created card in Backlog",
          atLabel: ru ? "3 ч назад" : "3h ago",
        },
      ],
      attachmentCount: 0,
      version: 1,
    },
    card_7: {
      id: "card_7",
      issueKey: "JC-007",
      title: ru
        ? "Горизонтальное масштабирование 2–4 реплик"
        : "Multi-replica Compose overlay (nginx / Caddy)",
      description: ru
        ? "docker-compose.scale.yml с общим Redis rate-limiter, кросс-реплика SSE fan-out и pre-serialized кадрами."
        : "docker-compose.scale.yml with Redis-shared throttler, cross-replica SSE fan-out, and zero sticky sessions.",
      priority: "medium",
      labelIds: ["lbl_perf"],
      cover: "grape",
      dueDay: 22,
      assigneeId: "m_vital",
      blocks: [],
      blockedBy: [],
      checklists: [
        {
          id: "chk_11",
          text: ru
            ? "Валидация nginx и Caddy конфигов"
            : "nginx -t & Caddy validate gates",
          done: true,
        },
      ],
      acceptanceCriteria: [
        ru
          ? "SSE ?since= без потери событий"
          : "SSE ?since= survives replica restart",
      ],
      definitionOfDone: [
        ru
          ? "Прогнаны deploy:test и smoke-sse"
          : "deploy:test & smoke-sse green",
      ],
      comments: [],
      history: [
        {
          id: "h_7",
          actorType: "human",
          actorName: ru ? "Виталий" : "Vitali",
          summary: ru ? "Переместил в «Готово»" : "Moved to Done",
          diff: ru ? "Проверка → Готово" : "Review → Done",
          atLabel: ru ? "4 ч назад" : "4h ago",
        },
      ],
      attachmentCount: 0,
      version: 3,
    },
  };

  const epics: DemoEpic[] = [
    {
      id: "epic_1",
      key: "EP-1",
      title: ru
        ? "Релиз v0.3 · Управление роем"
        : "Release v0.3 · Agent Governance",
      description: ru
        ? "Эпик в Backlog: агрегирует прогресс подзадач по всем колонкам доски и доступен в фильтрах и MCP."
        : "Backlog epic tracking cross-column subtask progress, shareable deep links, and MCP orchestration.",
      status: "active",
      color: "brand",
      ownerId: "m_vital",
      cardIds: ["card_1", "card_3", "card_4", "card_5"],
    },
  ];

  const columns: DemoColumn[] = [
    {
      id: "col_backlog",
      title: ru ? "Бэклог" : "Backlog",
      accent: "slate",
      cardIds: ["card_4", "card_6"],
    },
    {
      id: "col_progress",
      title: ru ? "В работе" : "In Progress",
      wipLimit: 3,
      accent: "brand",
      cardIds: ["card_2", "card_3"],
    },
    {
      id: "col_review",
      title: ru ? "Проверка" : "Review",
      wipLimit: 4,
      accent: "teal",
      cardIds: ["card_1"],
    },
    {
      id: "col_done",
      title: ru ? "Готово" : "Done",
      accent: "green",
      cardIds: ["card_5", "card_7"],
    },
  ];

  const approvals: DemoApproval[] = [
    {
      id: "apr_01",
      planHash: "sha256:9f4c82a1…e7b0",
      title: ru
        ? "Удалить устаревшую карточку JC-006"
        : "Delete stale fixture card JC-006",
      risk: "destructive",
      tokenName: "codex-worker-pat",
      sessionName: "nightly-release",
      targetCardId: "card_6",
      targetCardKey: "JC-006",
      status: "pending",
      commandSummary: "DELETE_CARD { cardId: JC-006 }",
      ttlMinutes: 55,
    },
  ];

  const sessions: DemoAgentSession[] = [
    {
      id: "sess_1",
      name: "nightly-release",
      tokenName: "codex-worker-pat",
      model: "codex-agent",
      status: "waiting_approval",
      currentCardKey: "JC-002",
      heartbeatSecondsAgo: 6,
    },
    {
      id: "sess_2",
      name: "pr-dod-guard",
      tokenName: "ci-reviewer-pat",
      model: "reviewer-v2",
      status: "idle",
      currentCardKey: "JC-001",
      heartbeatSecondsAgo: 42,
    },
  ];

  const runs: DemoAgentRun[] = [
    {
      id: "run_104",
      kind: "plan",
      tokenName: "codex-worker-pat",
      sessionName: "nightly-release",
      status: "applied",
      summary: ru
        ? "JC-001: закрыт чек-лист и перенесён в Проверка"
        : "JC-001: completed checklist & moved to Review",
      seq: 412,
      revertCardId: "card_1",
      revertFromColId: "col_progress",
      revertToColId: "col_review",
    },
  ];

  const inbox: DemoInboxItem[] = [
    {
      id: "inb_1",
      category: "mentions",
      title: ru
        ? "Мира упомянула @codex-worker в JC-002"
        : "Mira mentioned @codex-worker in JC-002",
      body: ru
        ? "Проверь условие requireChecklistsDone для колонки Готово."
        : "Please verify requireChecklistsDone before moving to Done.",
      cardId: "card_2",
      unread: true,
      atLabel: ru ? "8 мин назад" : "8m ago",
    },
    {
      id: "inb_2",
      category: "approvals",
      title: ru
        ? "Запрос подтверждения: DELETE_CARD (JC-006)"
        : "Approval requested: DELETE_CARD (JC-006)",
      body: "planHash sha256:9f4c82a1…e7b0 · codex-worker-pat",
      cardId: "card_6",
      approvalId: "apr_01",
      unread: true,
      atLabel: ru ? "2 мин назад" : "2m ago",
    },
    {
      id: "inb_3",
      category: "invitations",
      title: ru
        ? "Приглашение на доску «Platform Ops»"
        : "Board invitation: Platform Ops",
      body: ru ? "Роль: Member · от Виталия" : "Role: Member · from Vitali",
      unread: false,
      atLabel: ru ? "1 ч назад" : "1h ago",
    },
  ];

  const watchFeed: DemoWatchEntry[] = [
    {
      id: "w_1",
      seq: 414,
      actorType: "agent",
      actorName: "codex-worker",
      tokenName: "codex-worker-pat",
      cardKey: "JC-002",
      summary: ru
        ? "Зарезервировал карточку JC-002"
        : "Claimed lease on JC-002",
      diff: "15m lease",
      atLabel: ru ? "3 мин назад" : "3m ago",
    },
    {
      id: "w_2",
      seq: 413,
      actorType: "human",
      actorName: ru ? "Мира" : "Mira",
      cardKey: "JC-002",
      summary: ru
        ? "Отредактировала комментарий (ред. 2)"
        : "Edited comment (rev 2)",
      atLabel: ru ? "8 мин назад" : "8m ago",
    },
    {
      id: "w_3",
      seq: 412,
      actorType: "agent",
      actorName: "codex-worker",
      tokenName: "codex-worker-pat",
      cardKey: "JC-001",
      summary: ru ? "Переместил карточку JC-001" : "Moved JC-001",
      diff: ru ? "В работе → Проверка" : "In Progress → Review",
      atLabel: ru ? "14 мин назад" : "14m ago",
    },
  ];

  return {
    lang,
    view: "board",
    compact: false,
    background: "dots",
    columnStyle: "signature",
    workflowEnabled: true,
    agentsPaused: false,
    seq: 414,
    nextCardNumber: 8,
    columns,
    cards,
    labels,
    epics,
    members,
    approvals,
    sessions,
    runs,
    inbox,
    watchFeed,
    lastCommand: {
      endpoint: "POST /api/v1/boards/brd_launch/commands",
      status: "200 OK",
      request: {
        commandId: "cmd_414_claim",
        action: {
          type: "CLAIM_CARD",
          cardId: "card_2",
          leaseMs: 900000,
        },
        ifMatchVersions: { "card:card_2": 6 },
      },
      response: {
        seq: 414,
        versions: { "card:card_2": 6 },
        runId: null,
      },
    },
    undoStack: [],
    redoStack: [],
    bulkMode: false,
    selectedCardIds: [],
    filter: {
      query: "",
      onlyBlocked: false,
      onlyClaimed: false,
      epicId: null,
    },
    agentStepIndex: 0,
    epicExpanded: false,
  };
}

export function findCardColumn(
  state: DemoState,
  cardId: string,
): DemoColumn | undefined {
  return state.columns.find((col) => col.cardIds.includes(cardId));
}

export function getEpicProgress(
  state: DemoState,
  epic: DemoEpic,
): { done: number; total: number } {
  const doneCol = state.columns[state.columns.length - 1];
  const doneSet = new Set(doneCol ? doneCol.cardIds : []);
  let done = 0;
  let total = 0;
  for (const id of epic.cardIds) {
    if (!state.cards[id]) continue;
    total += 1;
    if (doneSet.has(id)) done += 1;
  }
  return { done, total };
}

export function checkMoveAllowed(
  state: DemoState,
  cardId: string,
  toColumnId: string,
): DemoActionResult {
  const card = state.cards[cardId];
  const fromCol = findCardColumn(state, cardId);
  const toCol = state.columns.find((col) => col.id === toColumnId);
  if (!card || !fromCol || !toCol) {
    return {
      ok: false,
      code: "invalid",
      message:
        state.lang === "ru"
          ? "Карточка или колонка не найдена"
          : "Card or column not found",
    };
  }
  if (fromCol.id === toCol.id) {
    return { ok: true, message: "" };
  }

  // Workflow check runs before WIP limit, matching backend CommandsService.
  if (state.workflowEnabled) {
    if (fromCol.id === "col_backlog" && toCol.id === "col_done") {
      return {
        ok: false,
        code: "workflow",
        message:
          state.lang === "ru"
            ? "Правило процесса: из Бэклога нельзя перепрыгнуть сразу в Готово."
            : "Workflow rule: cannot jump directly from Backlog to Done.",
      };
    }
    if (toCol.id === "col_done") {
      if (!card.assigneeId) {
        return {
          ok: false,
          code: "workflow",
          message:
            state.lang === "ru"
              ? "Условие перехода в Готово: нужен назначенный исполнитель."
              : "Workflow condition for Done: assignee is required.",
        };
      }
      const unchecked = card.checklists.some((item) => !item.done);
      if (unchecked) {
        return {
          ok: false,
          code: "workflow",
          message:
            state.lang === "ru"
              ? "Условие перехода в Готово: все пункты чек-листа должны быть выполнены."
              : "Workflow condition for Done: all checklist items must be completed.",
        };
      }
    }
  }

  if (toCol.wipLimit !== undefined && toCol.cardIds.length >= toCol.wipLimit) {
    return {
      ok: false,
      code: "wip",
      message:
        state.lang === "ru"
          ? `WIP-лимит колонки «${toCol.title}» (${toCol.wipLimit}/${toCol.wipLimit}) исчерпан.`
          : `WIP limit reached on "${toCol.title}" (${toCol.wipLimit}/${toCol.wipLimit}).`,
    };
  }

  return { ok: true, message: "" };
}

export function moveCard(
  state: DemoState,
  cardId: string,
  toColumnId: string,
  actorType: DemoActorType = "human",
): DemoActionResult {
  const fromCol = findCardColumn(state, cardId);
  const toCol = state.columns.find((col) => col.id === toColumnId);
  const card = state.cards[cardId];
  if (!fromCol || !toCol || !card) {
    return { ok: false, code: "invalid", message: "Invalid move" };
  }
  if (fromCol.id === toCol.id) {
    return { ok: true, message: "" };
  }

  const gate = checkMoveAllowed(state, cardId, toColumnId);
  if (!gate.ok) {
    state.lastCommand = {
      endpoint: "POST /api/v1/boards/brd_launch/commands",
      status: "409 Conflict",
      request: {
        commandId: `cmd_${state.seq + 1}_move`,
        action: {
          type: "MOVE_CARD",
          cardId,
          fromColumnId: fromCol.id,
          toColumnId: toCol.id,
        },
      },
      response:
        gate.code === "workflow"
          ? {
              code: "workflow_conflict",
              conflict: "workflow",
              workflow: {
                code: "condition_failed",
                fromColumnId: fromCol.id,
                toColumnId: toCol.id,
              },
            }
          : {
              code: "limit_exceeded",
              conflict: "wip",
              columnId: toCol.id,
              limit: toCol.wipLimit,
            },
    };
    return gate;
  }

  const before = cloneSnapshot(state);
  fromCol.cardIds = fromCol.cardIds.filter((id) => id !== cardId);
  toCol.cardIds = [...toCol.cardIds, cardId];
  state.seq += 1;
  card.version += 1;
  const actorName =
    actorType === "agent"
      ? "codex-worker"
      : state.lang === "ru"
        ? "Вы (демо)"
        : "You (demo)";
  const diff = `${fromCol.title} → ${toCol.title}`;
  card.history.unshift({
    id: `h_${state.seq}`,
    actorType,
    actorName,
    tokenName: actorType === "agent" ? "codex-worker-pat" : undefined,
    summary:
      state.lang === "ru"
        ? `Переместил в «${toCol.title}»`
        : `Moved to ${toCol.title}`,
    diff,
    atLabel: state.lang === "ru" ? "только что" : "just now",
  });
  state.watchFeed.unshift({
    id: `w_${state.seq}`,
    seq: state.seq,
    actorType,
    actorName,
    tokenName: actorType === "agent" ? "codex-worker-pat" : undefined,
    cardKey: card.issueKey,
    summary:
      state.lang === "ru"
        ? `Переместил ${card.issueKey}`
        : `Moved ${card.issueKey}`,
    diff,
    atLabel: state.lang === "ru" ? "только что" : "just now",
  });
  state.lastCommand = {
    endpoint: "POST /api/v1/boards/brd_launch/commands",
    status: "200 OK",
    request: {
      commandId: `cmd_${state.seq}_move`,
      action: {
        type: "MOVE_CARD",
        cardId,
        fromColumnId: fromCol.id,
        toColumnId: toCol.id,
      },
    },
    response: {
      seq: state.seq,
      versions: { [`card:${cardId}`]: card.version },
    },
  };
  pushUndo(state, `MOVE_CARD ${card.issueKey}`, before);
  return {
    ok: true,
    message:
      state.lang === "ru"
        ? `${card.issueKey} перемещена: ${diff}`
        : `Moved ${card.issueKey}: ${diff}`,
  };
}

export function addDemoCard(
  state: DemoState,
  columnId: string,
  title: string,
): DemoActionResult {
  const clean = title.trim();
  if (!clean) {
    return {
      ok: false,
      code: "invalid",
      message:
        state.lang === "ru"
          ? "Введите название карточки"
          : "Enter a card title",
    };
  }
  const col = state.columns.find((c) => c.id === columnId);
  if (!col) {
    return { ok: false, code: "invalid", message: "Column not found" };
  }
  if (col.wipLimit !== undefined && col.cardIds.length >= col.wipLimit) {
    return {
      ok: false,
      code: "wip",
      message:
        state.lang === "ru"
          ? `WIP-лимит колонки «${col.title}» (${col.wipLimit}/${col.wipLimit}) исчерпан.`
          : `WIP limit reached on "${col.title}" (${col.wipLimit}/${col.wipLimit}).`,
    };
  }

  const before = cloneSnapshot(state);
  const num = state.nextCardNumber;
  state.nextCardNumber += 1;
  state.seq += 1;
  const id = `card_${num}`;
  const issueKey = `JC-${String(num).padStart(3, "0")}`;

  state.cards[id] = {
    id,
    issueKey,
    title: clean,
    description:
      state.lang === "ru"
        ? "Создано прямо в интерактивной демо-доске."
        : "Created live inside the interactive demo workspace.",
    priority: "medium",
    labelIds: ["lbl_ui"],
    assigneeId: "m_vital",
    blocks: [],
    blockedBy: [],
    checklists: [],
    acceptanceCriteria: [],
    definitionOfDone: [],
    comments: [],
    history: [
      {
        id: `h_${state.seq}`,
        actorType: "human",
        actorName: state.lang === "ru" ? "Вы (демо)" : "You (demo)",
        summary:
          state.lang === "ru"
            ? `Создал карточку ${issueKey}`
            : `Created ${issueKey}`,
        atLabel: state.lang === "ru" ? "только что" : "just now",
      },
    ],
    attachmentCount: 0,
    version: 1,
  };
  col.cardIds = [...col.cardIds, id];
  state.watchFeed.unshift({
    id: `w_${state.seq}`,
    seq: state.seq,
    actorType: "human",
    actorName: state.lang === "ru" ? "Вы (демо)" : "You (demo)",
    cardKey: issueKey,
    summary:
      state.lang === "ru"
        ? `Создал ${issueKey}: ${clean}`
        : `Created ${issueKey}: ${clean}`,
    atLabel: state.lang === "ru" ? "только что" : "just now",
  });
  state.lastCommand = {
    endpoint: "POST /api/v1/boards/brd_launch/commands",
    status: "200 OK",
    request: {
      commandId: `cmd_${state.seq}_add`,
      action: {
        type: "ADD_CARD",
        newCardId: id,
        columnId: col.id,
        title: clean,
      },
    },
    response: {
      seq: state.seq,
      versions: { [`card:${id}`]: 1 },
    },
  };
  pushUndo(state, `ADD_CARD ${issueKey}`, before);
  return {
    ok: true,
    message:
      state.lang === "ru"
        ? `Создана карточка ${issueKey}`
        : `Created card ${issueKey}`,
  };
}

export function toggleChecklistItem(
  state: DemoState,
  cardId: string,
  itemId: string,
  actorType: DemoActorType = "human",
): DemoActionResult {
  const card = state.cards[cardId];
  const item = card?.checklists.find((c) => c.id === itemId);
  if (!card || !item) {
    return { ok: false, code: "invalid", message: "Item not found" };
  }
  const before = cloneSnapshot(state);
  item.done = !item.done;
  state.seq += 1;
  card.version += 1;
  const actorName =
    actorType === "agent"
      ? "codex-worker"
      : state.lang === "ru"
        ? "Вы (демо)"
        : "You (demo)";
  const summary = item.done
    ? state.lang === "ru"
      ? `Отметил «${item.text}»`
      : `Checked "${item.text}"`
    : state.lang === "ru"
      ? `Снял отметку «${item.text}»`
      : `Unchecked "${item.text}"`;
  card.history.unshift({
    id: `h_${state.seq}`,
    actorType,
    actorName,
    tokenName: actorType === "agent" ? "codex-worker-pat" : undefined,
    summary,
    atLabel: state.lang === "ru" ? "только что" : "just now",
  });
  state.watchFeed.unshift({
    id: `w_${state.seq}`,
    seq: state.seq,
    actorType,
    actorName,
    tokenName: actorType === "agent" ? "codex-worker-pat" : undefined,
    cardKey: card.issueKey,
    summary: `${card.issueKey}: ${summary}`,
    atLabel: state.lang === "ru" ? "только что" : "just now",
  });
  state.lastCommand = {
    endpoint: "POST /api/v1/boards/brd_launch/commands",
    status: "200 OK",
    request: {
      commandId: `cmd_${state.seq}_chk`,
      action: {
        type: "SET_CHECKLIST_ITEM_DONE",
        cardId,
        itemId,
        done: item.done,
      },
    },
    response: {
      seq: state.seq,
      versions: { [`card:${cardId}`]: card.version },
    },
  };
  pushUndo(state, `CHECKLIST ${card.issueKey}`, before);
  return { ok: true, message: summary };
}

export function scheduleCardDay(
  state: DemoState,
  cardId: string,
  day: number,
): DemoActionResult {
  const card = state.cards[cardId];
  if (!card) {
    return { ok: false, code: "invalid", message: "Card not found" };
  }
  const before = cloneSnapshot(state);
  card.dueDay = day;
  state.seq += 1;
  card.version += 1;
  const label =
    state.lang === "ru"
      ? `Срок для ${card.issueKey}: ${day} дек`
      : `Scheduled ${card.issueKey} for Dec ${day}`;
  state.watchFeed.unshift({
    id: `w_${state.seq}`,
    seq: state.seq,
    actorType: "human",
    actorName: state.lang === "ru" ? "Вы (демо)" : "You (demo)",
    cardKey: card.issueKey,
    summary: label,
    atLabel: state.lang === "ru" ? "только что" : "just now",
  });
  state.lastCommand = {
    endpoint: "POST /api/v1/boards/brd_launch/commands",
    status: "200 OK",
    request: {
      commandId: `cmd_${state.seq}_due`,
      action: {
        type: "SET_CARD_DUE_DATE",
        cardId,
        dueDate: day,
      },
    },
    response: {
      seq: state.seq,
      versions: { [`card:${cardId}`]: card.version },
    },
  };
  pushUndo(state, `DUE_DATE ${card.issueKey}`, before);
  return { ok: true, message: label };
}

export function undoDemo(state: DemoState): DemoActionResult {
  const step = state.undoStack.pop();
  if (!step) {
    return {
      ok: false,
      code: "invalid",
      message: state.lang === "ru" ? "Нечего отменять" : "Nothing to undo",
    };
  }
  applySnapshot(state, step.before);
  state.seq += 1;
  state.redoStack.push(step);
  state.lastCommand = {
    endpoint: "POST /api/v1/boards/brd_launch/commands",
    status: "200 OK (inverse)",
    request: {
      commandId: `cmd_${state.seq}_undo`,
      action: { type: "INVERSE", label: step.label, inverse: true },
    },
    response: { seq: state.seq, inverse: true },
  };
  return {
    ok: true,
    message:
      state.lang === "ru" ? `Отменено: ${step.label}` : `Undid: ${step.label}`,
  };
}

export function redoDemo(state: DemoState): DemoActionResult {
  const step = state.redoStack.pop();
  if (!step) {
    return {
      ok: false,
      code: "invalid",
      message: state.lang === "ru" ? "Нечего повторять" : "Nothing to redo",
    };
  }
  applySnapshot(state, step.after);
  state.seq += 1;
  state.undoStack.push(step);
  state.lastCommand = {
    endpoint: "POST /api/v1/boards/brd_launch/commands",
    status: "200 OK (redo)",
    request: {
      commandId: `cmd_${state.seq}_redo`,
      action: { type: "REDO", label: step.label },
    },
    response: { seq: state.seq },
  };
  return {
    ok: true,
    message:
      state.lang === "ru" ? `Повторено: ${step.label}` : `Redid: ${step.label}`,
  };
}

export function toggleAgentsPaused(state: DemoState): DemoActionResult {
  state.agentsPaused = !state.agentsPaused;
  for (const s of state.sessions) {
    if (state.agentsPaused) {
      s.status = "paused";
    } else {
      s.status = s.id === "sess_1" ? "active" : "idle";
    }
  }
  state.lastCommand = {
    endpoint: state.agentsPaused
      ? "POST /api/v1/boards/brd_launch/agents/pause"
      : "POST /api/v1/boards/brd_launch/agents/resume",
    status: "200 OK",
    request: state.agentsPaused
      ? { reason: "Operator emergency pause from workspace bar" }
      : {},
    response: { paused: state.agentsPaused },
  };
  return {
    ok: true,
    message: state.agentsPaused
      ? state.lang === "ru"
        ? "Агенты на доске поставлены на паузу (403 agent_paused для записей)"
        : "Board agents paused (new writes return 403 agent_paused)"
      : state.lang === "ru"
        ? "Работа агентов возобновлена"
        : "Board agents resumed",
  };
}

export function runNextAgentStep(state: DemoState): DemoActionResult {
  if (state.agentsPaused) {
    state.lastCommand = {
      endpoint: "POST /api/v1/boards/brd_launch/cards/card_2/move",
      status: "403 Forbidden",
      request: {
        headers: {
          Authorization: "Bearer jnk_…codex",
          "X-Agent-Session": "sess_1",
        },
      },
      response: {
        code: "agent_paused",
        pauseScope: "board",
        retryable: false,
      },
    };
    return {
      ok: false,
      code: "agent_paused",
      message:
        state.lang === "ru"
          ? "403 agent_paused: запись отклонена, пока активна пауза доски."
          : "403 agent_paused: write blocked while board agent pause is active.",
    };
  }

  const step = state.agentStepIndex % 4;
  state.agentStepIndex += 1;

  if (step === 0) {
    const card2 = state.cards["card_2"];
    const chk5 = card2?.checklists.find((c) => c.id === "chk_5");
    if (card2 && chk5 && !chk5.done) {
      return toggleChecklistItem(state, "card_2", "chk_5", "agent");
    }
  }

  if (step === 1) {
    const card2 = state.cards["card_2"];
    const col = findCardColumn(state, "card_2");
    if (card2 && col && col.id !== "col_review") {
      card2.claimedBy = undefined;
      card2.claimToken = undefined;
      card2.claimMinutesLeft = undefined;
      const res = moveCard(state, "card_2", "col_review", "agent");
      state.runs.unshift({
        id: `run_${state.seq}`,
        kind: "batch",
        tokenName: "codex-worker-pat",
        sessionName: "nightly-release",
        status: "applied",
        summary:
          state.lang === "ru"
            ? "JC-002: снят лизинг и перенесён в Проверка"
            : "JC-002: released lease & moved to Review",
        seq: state.seq,
        revertCardId: "card_2",
        revertFromColId: col.id,
        revertToColId: "col_review",
      });
      return res;
    }
  }

  if (step === 2) {
    const card4 = state.cards["card_4"];
    if (card4) {
      state.seq += 1;
      card4.claimedBy = "m_codex";
      card4.claimToken = "codex-worker-pat";
      card4.claimMinutesLeft = 15;
      card4.assigneeId = "m_codex";
      card4.comments.unshift({
        id: `cmt_${state.seq}`,
        authorId: "m_codex",
        actorType: "agent",
        tokenName: "codex-worker-pat",
        kind: "status",
        text:
          state.lang === "ru"
            ? "Принял JC-004 в работу через janosik_wait_for_work (лизинг 15 мин)."
            : "Picked up JC-004 via janosik_wait_for_work (15m lease).",
        atLabel: state.lang === "ru" ? "только что" : "just now",
      });
      state.watchFeed.unshift({
        id: `w_${state.seq}`,
        seq: state.seq,
        actorType: "agent",
        actorName: "codex-worker",
        tokenName: "codex-worker-pat",
        cardKey: "JC-004",
        summary:
          state.lang === "ru"
            ? "Взял JC-004 через wait_for_work"
            : "Claimed JC-004 via wait_for_work",
        diff: "15m lease",
        atLabel: state.lang === "ru" ? "только что" : "just now",
      });
      state.lastCommand = {
        endpoint: "POST /api/v1/boards/brd_launch/cards/card_4/claim",
        status: "200 OK",
        request: {
          commandId: `cmd_${state.seq}_claim`,
          leaseMs: 900000,
        },
        response: { seq: state.seq, claimedBy: "codex-worker" },
      };
      return {
        ok: true,
        message:
          state.lang === "ru"
            ? "codex-worker взял JC-004 в работу (лизинг 15 мин)"
            : "codex-worker claimed JC-004 (15m lease)",
      };
    }
  }

  // Step 3: demonstrate approval_required gate on destructive action.
  const pending = state.approvals.find((a) => a.status === "pending");
  if (!pending && state.cards["card_6"]) {
    state.approvals.unshift({
      id: `apr_${state.seq + 1}`,
      planHash: "sha256:9f4c82a1…e7b0",
      title:
        state.lang === "ru" ? "Удалить карточку JC-006" : "Delete card JC-006",
      risk: "destructive",
      tokenName: "codex-worker-pat",
      sessionName: "nightly-release",
      targetCardId: "card_6",
      targetCardKey: "JC-006",
      status: "pending",
      commandSummary: "DELETE_CARD { cardId: JC-006 }",
      ttlMinutes: 60,
    });
  }
  state.lastCommand = {
    endpoint: "POST /api/v1/boards/brd_launch/commands",
    status: "409 Conflict",
    request: {
      commandId: `cmd_${state.seq + 1}_del`,
      action: { type: "DELETE_CARD", cardId: "card_6" },
    },
    response: {
      code: "approval_required",
      planHash: "sha256:9f4c82a1…e7b0",
      approvalId: state.approvals[0]?.id ?? "apr_01",
    },
  };
  return {
    ok: false,
    code: "approval_required",
    message:
      state.lang === "ru"
        ? "409 approval_required: удаление JC-006 ждёт подтверждения ADMIN в Agent Control."
        : "409 approval_required: deleting JC-006 awaits ADMIN approval in Agent Control.",
  };
}

export function decideApproval(
  state: DemoState,
  approvalId: string,
  decision: "approved" | "rejected",
): DemoActionResult {
  const approval = state.approvals.find((a) => a.id === approvalId);
  if (!approval || approval.status !== "pending") {
    return {
      ok: false,
      code: "invalid",
      message:
        state.lang === "ru"
          ? "Запрос уже обработан"
          : "Approval already resolved",
    };
  }
  if (decision === "rejected") {
    approval.status = "rejected";
    return {
      ok: true,
      message:
        state.lang === "ru"
          ? `Отклонено: ${approval.targetCardKey}`
          : `Rejected plan for ${approval.targetCardKey}`,
    };
  }

  const before = cloneSnapshot(state);
  approval.status = "consumed";
  state.seq += 1;
  const targetId = approval.targetCardId;
  const col = findCardColumn(state, targetId);
  if (col) {
    col.cardIds = col.cardIds.filter((id) => id !== targetId);
  }
  delete state.cards[targetId];
  state.watchFeed.unshift({
    id: `w_${state.seq}`,
    seq: state.seq,
    actorType: "agent",
    actorName: "codex-worker",
    tokenName: approval.tokenName,
    cardKey: approval.targetCardKey,
    summary:
      state.lang === "ru"
        ? `Выполнил одобренный план: удалена ${approval.targetCardKey}`
        : `Applied approved plan: deleted ${approval.targetCardKey}`,
    atLabel: state.lang === "ru" ? "только что" : "just now",
  });
  state.runs.unshift({
    id: `run_${state.seq}`,
    kind: "destructive",
    tokenName: approval.tokenName,
    sessionName: approval.sessionName,
    status: "applied",
    summary:
      state.lang === "ru"
        ? `Удалена ${approval.targetCardKey} по approval ${approval.id}`
        : `Deleted ${approval.targetCardKey} (approved via ${approval.id})`,
    seq: state.seq,
  });
  state.lastCommand = {
    endpoint: "POST /api/v1/boards/brd_launch/plans/apply",
    status: "200 OK",
    request: {
      planHash: approval.planHash,
      approvalId: approval.id,
    },
    response: { seq: state.seq, runId: `run_${state.seq}` },
  };
  pushUndo(state, `APPROVE ${approval.targetCardKey}`, before);
  return {
    ok: true,
    message:
      state.lang === "ru"
        ? `План одобрен и выполнен (${approval.targetCardKey})`
        : `Approved & applied plan (${approval.targetCardKey})`,
  };
}

export function revertAgentRun(
  state: DemoState,
  runId: string,
): DemoActionResult {
  const run = state.runs.find((r) => r.id === runId);
  if (!run || run.status !== "applied") {
    return {
      ok: false,
      code: "invalid",
      message:
        state.lang === "ru" ? "Запуск уже откачен" : "Run already reverted",
    };
  }
  run.status = "reverted";
  if (
    run.revertCardId &&
    run.revertFromColId &&
    state.cards[run.revertCardId]
  ) {
    const col = findCardColumn(state, run.revertCardId);
    const targetCol = state.columns.find((c) => c.id === run.revertFromColId);
    if (col && targetCol && col.id !== targetCol.id) {
      col.cardIds = col.cardIds.filter((id) => id !== run.revertCardId);
      targetCol.cardIds = [...targetCol.cardIds, run.revertCardId];
    }
  }
  state.seq += 1;
  state.watchFeed.unshift({
    id: `w_${state.seq}`,
    seq: state.seq,
    actorType: "admin",
    actorName: state.lang === "ru" ? "Вы (ADMIN)" : "You (ADMIN)",
    summary:
      state.lang === "ru"
        ? `Откатил запуск ${run.id}`
        : `Reverted agent run ${run.id}`,
    atLabel: state.lang === "ru" ? "только что" : "just now",
  });
  return {
    ok: true,
    message:
      state.lang === "ru"
        ? `Откат ${run.id} применён без конфликтов`
        : `Reverted ${run.id} cleanly`,
  };
}

export function applyBulkMove(
  state: DemoState,
  toColumnId: string,
): DemoActionResult {
  if (state.selectedCardIds.length === 0) {
    return {
      ok: false,
      code: "invalid",
      message: state.lang === "ru" ? "Выберите карточки" : "Select cards first",
    };
  }
  let moved = 0;
  let lastError = "";
  for (const id of [...state.selectedCardIds]) {
    const res = moveCard(state, id, toColumnId, "human");
    if (res.ok) moved += 1;
    else if (res.message) lastError = res.message;
  }
  state.selectedCardIds = [];
  state.bulkMode = false;
  if (moved === 0 && lastError) {
    return { ok: false, code: "workflow", message: lastError };
  }
  return {
    ok: true,
    message:
      state.lang === "ru"
        ? `Массово перемещено карточек: ${moved}${lastError ? ` (${lastError})` : ""}`
        : `Bulk moved ${moved} card(s)${lastError ? ` (${lastError})` : ""}`,
  };
}

export function matchesCardFilter(state: DemoState, card: DemoCard): boolean {
  const { query, onlyBlocked, onlyClaimed, epicId } = state.filter;
  if (onlyBlocked && card.blockedBy.length === 0) return false;
  if (onlyClaimed && !card.claimedBy) return false;
  if (epicId && card.epicId !== epicId) return false;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const labelNames = card.labelIds
    .map((id) => state.labels.find((l) => l.id === id)?.name ?? "")
    .join(" ");
  const comments = card.comments.map((c) => c.text).join(" ");
  const hay =
    `${card.issueKey} ${card.title} ${card.description} ${labelNames} ${comments}`.toLowerCase();
  return hay.includes(q);
}
