import type { Lang } from "../i18n/ui";
import {
  addDemoCard,
  applyBulkMove,
  checkMoveAllowed,
  createInitialDemoState,
  decideApproval,
  findCardColumn,
  getEpicProgress,
  matchesCardFilter,
  moveCard,
  redoDemo,
  revertAgentRun,
  runNextAgentStep,
  scheduleCardDay,
  toggleAgentsPaused,
  toggleChecklistItem,
  undoDemo,
  type DemoBackground,
  type DemoCard,
  type DemoColumnStyle,
  type DemoPriority,
  type DemoState,
  type DemoView,
} from "../lib/demo-engine";

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

type ModalState =
  | { kind: "none" }
  | { kind: "card"; cardId: string; tab: "details" | "history" }
  | { kind: "agents"; tab: "inbox" | "live" | "runs" }
  | { kind: "workflow"; tab: "rules" | "matrix" }
  | { kind: "palette"; query: string }
  | { kind: "inbox"; tab: "all" | "mentions" | "approvals" | "invitations" };

interface Copy {
  boardName: string;
  views: Record<DemoView, string>;
  searchBtn: string;
  workflowBtn: string;
  agentsBtn: string;
  inboxBtn: string;
  undo: string;
  redo: string;
  reset: string;
  filterPlaceholder: string;
  chipBlocked: string;
  chipClaimed: string;
  chipEpic: string;
  selectBtn: string;
  compactBtn: string;
  bgLabel: string;
  colStyleLabel: string;
  runAgent: string;
  pauseAgents: string;
  resumeAgents: string;
  pausedBanner: string;
  epicBadge: string;
  epicSubtasks: string;
  addCardPlaceholder: string;
  addCardBtn: string;
  bulkSelected: string;
  bulkMoveReview: string;
  bulkClear: string;
  unscheduled: string;
  scheduleToday: string;
  tableCols: {
    key: string;
    title: string;
    column: string;
    priority: string;
    assignee: string;
    progress: string;
  };
  watchStats: {
    cards: string;
    columns: string;
    online: string;
    roster: string;
    feed: string;
  };
  cmdLogTitle: string;
  cmdLogHint: string;
  priorities: Record<DemoPriority, string>;
  backgrounds: Record<DemoBackground, string>;
  colStyles: Record<DemoColumnStyle, string>;
  cardModal: {
    details: string;
    history: string;
    copyLink: string;
    copied: string;
    moveTo: string;
    releaseClaim: string;
    claimedBy: string;
    taskSpec: string;
    ac: string;
    dod: string;
    checklists: string;
    links: string;
    blocks: string;
    blockedBy: string;
    comments: string;
    noComments: string;
    edited: string;
    close: string;
  };
  agentsModal: {
    title: string;
    inbox: string;
    live: string;
    runs: string;
    approve: string;
    reject: string;
    revert: string;
    reverted: string;
    emptyApprovals: string;
    pauseBoard: string;
    resumeBoard: string;
    heartbeat: string;
  };
  workflowModal: {
    title: string;
    rules: string;
    matrix: string;
    toggle: string;
    hint: string;
    from: string;
    to: string;
    gateDone: string;
    gateNoJump: string;
  };
  paletteModal: {
    placeholder: string;
    empty: string;
    commandsTitle: string;
    cardsTitle: string;
  };
  inboxModal: {
    title: string;
    all: string;
    mentions: string;
    approvals: string;
    invitations: string;
    markAll: string;
    empty: string;
  };
}

const COPY: Record<Lang, Copy> = {
  en: {
    boardName: "Product Launch · v0.3",
    views: {
      board: "Board",
      calendar: "Calendar",
      table: "Table",
      watch: "Watch",
    },
    searchBtn: "Search",
    workflowBtn: "Workflow",
    agentsBtn: "Agents",
    inboxBtn: "Inbox",
    undo: "Undo",
    redo: "Redo",
    reset: "Reset",
    filterPlaceholder: "Filter by JC-key, text, label…",
    chipBlocked: "Blocked",
    chipClaimed: "Claimed",
    chipEpic: "EP-1",
    selectBtn: "Select",
    compactBtn: "Simplify",
    bgLabel: "Backdrop",
    colStyleLabel: "Style",
    runAgent: "Run agent step",
    pauseAgents: "Pause agents",
    resumeAgents: "Resume agents",
    pausedBanner:
      "Board agents are paused — reads and heartbeats stay online while writes return 403 agent_paused.",
    epicBadge: "Epic",
    epicSubtasks: "subtasks",
    addCardPlaceholder: "Add a card to Backlog…",
    addCardBtn: "Add",
    bulkSelected: "selected",
    bulkMoveReview: "Move to Review",
    bulkClear: "Clear",
    unscheduled: "Unscheduled",
    scheduleToday: "Schedule Dec 20",
    tableCols: {
      key: "Key",
      title: "Title",
      column: "Column",
      priority: "Priority",
      assignee: "Owner",
      progress: "Checklist",
    },
    watchStats: {
      cards: "Active cards",
      columns: "Columns",
      online: "Online now",
      roster: "Columns & roster",
      feed: "Live command & activity stream",
    },
    cmdLogTitle: "Command Log Wire",
    cmdLogHint: "Shared boardReducer payload",
    priorities: {
      blocker: "Blocker",
      highest: "Highest",
      high: "High",
      medium: "Medium",
      low: "Low",
      lowest: "Lowest",
    },
    backgrounds: {
      flat: "Solid",
      paper: "Paper",
      dots: "Dots",
      grid: "Grid",
      concentric: "Concentric",
    },
    colStyles: {
      signature: "Signature",
      rail: "Top rail",
      left: "Left rail",
      wash: "Wash",
      glow: "Glow",
      band: "Band",
    },
    cardModal: {
      details: "Details",
      history: "History",
      copyLink: "Copy link",
      copied: "Copied deep link",
      moveTo: "Move column",
      releaseClaim: "Release claim",
      claimedBy: "Claimed by",
      taskSpec: "Task spec (agent contract)",
      ac: "Acceptance criteria",
      dod: "Definition of done",
      checklists: "Checklists",
      links: "Linked cards",
      blocks: "Blocks",
      blockedBy: "Blocked by",
      comments: "Typed comments",
      noComments: "No comments yet",
      edited: "edited",
      close: "Close",
    },
    agentsModal: {
      title: "Agent Control",
      inbox: "Inbox",
      live: "Live",
      runs: "Runs",
      approve: "Approve plan",
      reject: "Reject",
      revert: "Revert run",
      reverted: "Reverted",
      emptyApprovals: "No pending approvals — trigger step 4 or reset demo.",
      pauseBoard: "Pause board agents",
      resumeBoard: "Resume board agents",
      heartbeat: "heartbeat",
    },
    workflowModal: {
      title: "Board Workflow Rules",
      rules: "By column",
      matrix: "Matrix",
      toggle: "Enforce workflow transitions",
      hint: "Try moving an incomplete card to Done to see the guard in action.",
      from: "From",
      to: "To",
      gateDone: "Requires assignee + all checklist items done",
      gateNoJump: "Direct Backlog → Done skip forbidden",
    },
    paletteModal: {
      placeholder: "Search JC-001, comments, or type > for commands…",
      empty: "No matching cards or commands.",
      commandsTitle: "Workspace commands",
      cardsTitle: "Cards",
    },
    inboxModal: {
      title: "Personal Inbox",
      all: "All",
      mentions: "Mentions",
      approvals: "Approvals",
      invitations: "Invites",
      markAll: "Mark all read",
      empty: "Nothing in this inbox tab.",
    },
  },
  ru: {
    boardName: "Запуск продукта · v0.3",
    views: {
      board: "Доска",
      calendar: "Календарь",
      table: "Таблица",
      watch: "Watch",
    },
    searchBtn: "Поиск",
    workflowBtn: "Процесс",
    agentsBtn: "Агенты",
    inboxBtn: "Входящие",
    undo: "Отмена",
    redo: "Повтор",
    reset: "Сброс",
    filterPlaceholder: "Фильтр по JC-ключу, тексту, метке…",
    chipBlocked: "Блок",
    chipClaimed: "Лизинг",
    chipEpic: "EP-1",
    selectBtn: "Выбор",
    compactBtn: "Компактно",
    bgLabel: "Фон",
    colStyleLabel: "Стиль",
    runAgent: "Шаг агента",
    pauseAgents: "Пауза агентов",
    resumeAgents: "Возобновить",
    pausedBanner:
      "Агенты на доске на паузе — чтение и heartbeat работают, а запись отвечает 403 agent_paused.",
    epicBadge: "Эпик",
    epicSubtasks: "подзадач",
    addCardPlaceholder: "Новая карточка в Бэклог…",
    addCardBtn: "Добавить",
    bulkSelected: "выбрано",
    bulkMoveReview: "В Проверку",
    bulkClear: "Снять",
    unscheduled: "Без срока",
    scheduleToday: "На 20 дек",
    tableCols: {
      key: "Ключ",
      title: "Название",
      column: "Колонка",
      priority: "Приоритет",
      assignee: "Исполнитель",
      progress: "Чек-лист",
    },
    watchStats: {
      cards: "Активных карточек",
      columns: "Колонок",
      online: "Онлайн сейчас",
      roster: "Колонки и участники",
      feed: "Живой поток команд и активности",
    },
    cmdLogTitle: "Канал команд API",
    cmdLogHint: "Единый boardReducer",
    priorities: {
      blocker: "Блокер",
      highest: "Крит.",
      high: "Высокий",
      medium: "Средний",
      low: "Низкий",
      lowest: "Низший",
    },
    backgrounds: {
      flat: "Однотонный",
      paper: "Бумага",
      dots: "Точки",
      grid: "Сетка",
      concentric: "Круги",
    },
    colStyles: {
      signature: "Фирменный",
      rail: "Верхняя полоса",
      left: "Левая полоса",
      wash: "Заливка",
      glow: "Свечение",
      band: "Шапка",
    },
    cardModal: {
      details: "Карточка",
      history: "История",
      copyLink: "Копировать ссылку",
      copied: "Ссылка скопирована",
      moveTo: "Переместить в",
      releaseClaim: "Снять лизинг",
      claimedBy: "Зарезервировал",
      taskSpec: "Контракт задачи (Task spec)",
      ac: "Критерии приёмки",
      dod: "Definition of Done",
      checklists: "Чек-листы",
      links: "Связи карточек",
      blocks: "Блокирует",
      blockedBy: "Заблокирована",
      comments: "Типизированные комментарии",
      noComments: "Комментариев пока нет",
      edited: "изм.",
      close: "Закрыть",
    },
    agentsModal: {
      title: "Управление агентами",
      inbox: "Очередь",
      live: "Live",
      runs: "Запуски",
      approve: "Одобрить план",
      reject: "Отклонить",
      revert: "Откатить запуск",
      reverted: "Откачен",
      emptyApprovals:
        "Нет ожидающих подтверждений — нажмите «Шаг агента» или сбросьте демо.",
      pauseBoard: "Пауза агентов доски",
      resumeBoard: "Возобновить агентов",
      heartbeat: "heartbeat",
    },
    workflowModal: {
      title: "Правила процесса доски",
      rules: "По колонкам",
      matrix: "Матрица",
      toggle: "Включить контроль переходов",
      hint: "Попробуйте перенести неполную карточку в «Готово», чтобы увидеть гвард.",
      from: "Откуда",
      to: "Куда",
      gateDone: "Нужен исполнитель + завершённый чек-лист",
      gateNoJump: "Прямой прыжок Бэклог → Готово запрещён",
    },
    paletteModal: {
      placeholder: "Поиск по JC-001, комментариям или > для команд…",
      empty: "Ничего не найдено.",
      commandsTitle: "Команды рабочего пространства",
      cardsTitle: "Карточки",
    },
    inboxModal: {
      title: "Персональный Inbox",
      all: "Все",
      mentions: "Упоминания",
      approvals: "Апрувы",
      invitations: "Инвайты",
      markAll: "Прочитать все",
      empty: "В этой вкладке пусто.",
    },
  },
};

function mountDemo(root: HTMLElement): void {
  const lang: Lang = root.dataset.lang === "ru" ? "ru" : "en";
  const c = COPY[lang];
  let state: DemoState = createInitialDemoState(lang);
  let modal: ModalState = { kind: "none" };
  let toast: { text: string; tone: "ok" | "warn" } | null = null;
  let toastTimer: number | undefined;
  let cmdLogOpen = false;
  let tableSort: {
    key: "key" | "title" | "column" | "priority";
    asc: boolean;
  } = { key: "key", asc: true };
  let draggedCardId: string | null = null;

  function showToast(text: string, tone: "ok" | "warn" = "ok"): void {
    toast = { text, tone };
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toast = null;
      renderToast();
    }, 3400);
    renderToast();
  }

  function renderToast(): void {
    const slot = root.querySelector<HTMLElement>("[data-demo-toast]");
    if (!slot) return;
    if (!toast) {
      slot.innerHTML = "";
      slot.hidden = true;
      return;
    }
    slot.hidden = false;
    slot.innerHTML = `<div class="dm-toast dm-toast--${toast.tone}" role="status">${esc(toast.text)}</div>`;
  }

  function renderMemberAvatar(memberId: string | undefined): string {
    if (!memberId) return "";
    const m = state.members.find((item) => item.id === memberId);
    if (!m) return "";
    return `<span class="dm-avatar" style="background:${esc(m.color)}" title="${esc(m.name)} (${esc(m.role)})">${esc(m.initials)}</span>`;
  }

  function renderBoardView(): string {
    const epic = state.epics[0];
    const epicProg = epic
      ? getEpicProgress(state, epic)
      : { done: 0, total: 0 };
    const showEpic =
      epic &&
      (!state.filter.query ||
        `${epic.key} ${epic.title}`
          .toLowerCase()
          .includes(state.filter.query.toLowerCase()));

    return `<div class="dm-columns" data-col-style="${esc(state.columnStyle)}">
      ${state.columns
        .map((col, colIdx) => {
          const visibleCards = col.cardIds
            .map((id) => state.cards[id])
            .filter(
              (card): card is DemoCard =>
                card !== undefined && matchesCardFilter(state, card),
            );
          const atLimit =
            col.wipLimit !== undefined && col.cardIds.length >= col.wipLimit;
          const prevCol = colIdx > 0 ? state.columns[colIdx - 1] : undefined;
          const nextCol =
            colIdx < state.columns.length - 1
              ? state.columns[colIdx + 1]
              : undefined;

          const epicHtml =
            col.id === "col_backlog" && showEpic
              ? `<div class="dm-epic" data-accent="brand">
                  <div class="dm-epic-head">
                    <span class="dm-epic-tag">${esc(c.epicBadge)} · ${esc(epic.key)}</span>
                    <button type="button" class="dm-epic-toggle" data-action="toggle-epic" aria-expanded="${String(state.epicExpanded)}">
                      ${epicProg.done}/${epicProg.total} ${esc(c.epicSubtasks)}
                    </button>
                  </div>
                  <div class="dm-epic-title">${esc(epic.title)}</div>
                  <div class="dm-progress"><span style="width:${epicProg.total ? Math.round((epicProg.done / epicProg.total) * 100) : 0}%"></span></div>
                  ${
                    state.epicExpanded
                      ? `<ul class="dm-epic-list">${epic.cardIds
                          .map((cid) => state.cards[cid])
                          .filter((x): x is DemoCard => Boolean(x))
                          .map(
                            (sub) =>
                              `<li><button type="button" class="dm-epic-sub" data-action="open-card" data-card-id="${esc(sub.id)}"><b>${esc(sub.issueKey)}</b><span>${esc(sub.title)}</span></button></li>`,
                          )
                          .join("")}</ul>`
                      : ""
                  }
                </div>`
              : "";

          return `<section class="dm-col dm-col--${esc(col.accent ?? "slate")}" data-drop-col="${esc(col.id)}">
            <header class="dm-col-head">
              <div class="dm-col-title-wrap">
                <span class="dm-col-dot"></span>
                <h3 class="dm-col-title">${esc(col.title)}</h3>
              </div>
              <span class="dm-wip ${atLimit ? "is-limit" : ""}">${col.wipLimit !== undefined ? `${col.cardIds.length}/${col.wipLimit}` : col.cardIds.length}</span>
            </header>
            <div class="dm-col-body">
              ${epicHtml}
              ${visibleCards
                .map((card) => {
                  const doneItems = card.checklists.filter(
                    (i) => i.done,
                  ).length;
                  const totalItems = card.checklists.length;
                  const selected = state.selectedCardIds.includes(card.id);
                  const blocked = card.blockedBy.length > 0;
                  const claimed = Boolean(card.claimedBy);
                  const prevAllowed = prevCol
                    ? checkMoveAllowed(state, card.id, prevCol.id)
                    : null;
                  const nextAllowed = nextCol
                    ? checkMoveAllowed(state, card.id, nextCol.id)
                    : null;

                  if (state.compact) {
                    return `<article class="dm-card dm-card--compact ${claimed ? "is-claimed" : ""} ${selected ? "is-selected" : ""}" draggable="true" data-card-id="${esc(card.id)}">
                      <div class="dm-compact-row">
                        ${
                          state.bulkMode
                            ? `<input type="checkbox" class="dm-bulk-chk" data-action="toggle-select" data-card-id="${esc(card.id)}" ${selected ? "checked" : ""} aria-label="${esc(card.issueKey)}" />`
                            : ""
                        }
                        <span class="dm-key">${esc(card.issueKey)}</span>
                        <button type="button" class="dm-card-link" data-action="open-card" data-card-id="${esc(card.id)}">${esc(card.title)}</button>
                        <span class="dm-compact-meta">
                          ${blocked ? `<span class="dm-pill dm-pill--danger">${esc(c.chipBlocked)}</span>` : ""}
                          ${totalItems > 0 ? `<span class="dm-meta-chip">${doneItems}/${totalItems}</span>` : ""}
                          ${renderMemberAvatar(card.assigneeId)}
                        </span>
                      </div>
                    </article>`;
                  }

                  return `<article class="dm-card ${claimed ? "is-claimed" : ""} ${selected ? "is-selected" : ""}" draggable="true" data-card-id="${esc(card.id)}">
                    ${card.cover ? `<div class="dm-cover dm-cover--${esc(card.cover)}"></div>` : ""}
                    <div class="dm-card-inner">
                      <div class="dm-card-top">
                        <div class="dm-card-keys">
                          ${
                            state.bulkMode
                              ? `<input type="checkbox" class="dm-bulk-chk" data-action="toggle-select" data-card-id="${esc(card.id)}" ${selected ? "checked" : ""} aria-label="${esc(card.issueKey)}" />`
                              : ""
                          }
                          <span class="dm-key">${esc(card.issueKey)}</span>
                          ${card.epicId ? `<span class="dm-epic-mini">EP-1</span>` : ""}
                        </div>
                        <span class="dm-prio dm-prio--${esc(card.priority)}">${esc(c.priorities[card.priority])}</span>
                      </div>
                      <button type="button" class="dm-card-title" data-action="open-card" data-card-id="${esc(card.id)}">${esc(card.title)}</button>
                      <div class="dm-labels">
                        ${card.labelIds
                          .map((lid) => state.labels.find((l) => l.id === lid))
                          .filter((l): l is NonNullable<typeof l> => Boolean(l))
                          .map(
                            (l) =>
                              `<span class="dm-label dm-label--${esc(l.color)}">${esc(l.name)}</span>`,
                          )
                          .join("")}
                      </div>
                      ${
                        claimed
                          ? `<div class="dm-claim-pill"><span class="dm-pulse"></span>${esc(card.claimToken ?? "agent")} · ${card.claimMinutesLeft ?? 15}m</div>`
                          : ""
                      }
                      <div class="dm-card-foot">
                        <div class="dm-card-badges">
                          ${blocked ? `<span class="dm-pill dm-pill--danger">${esc(c.chipBlocked)}</span>` : ""}
                          ${totalItems > 0 ? `<span class="dm-meta-chip">✓ ${doneItems}/${totalItems}</span>` : ""}
                          ${card.comments.length > 0 ? `<span class="dm-meta-chip">💬 ${card.comments.length}</span>` : ""}
                          ${card.dueDay !== undefined ? `<span class="dm-meta-chip ${card.dueDay <= 11 ? "is-soon" : ""}">Dec ${card.dueDay}</span>` : ""}
                        </div>
                        <div class="dm-card-controls">
                          ${
                            prevCol
                              ? `<button type="button" class="dm-move-btn ${prevAllowed && !prevAllowed.ok ? "is-gated" : ""}" data-action="move-card" data-card-id="${esc(card.id)}" data-to-col="${esc(prevCol.id)}" title="${esc(prevAllowed && !prevAllowed.ok ? prevAllowed.message : `${prevCol.title}`)}">←</button>`
                              : ""
                          }
                          ${
                            nextCol
                              ? `<button type="button" class="dm-move-btn ${nextAllowed && !nextAllowed.ok ? "is-gated" : ""}" data-action="move-card" data-card-id="${esc(card.id)}" data-to-col="${esc(nextCol.id)}" title="${esc(nextAllowed && !nextAllowed.ok ? nextAllowed.message : `${nextCol.title}`)}">→</button>`
                              : ""
                          }
                          ${renderMemberAvatar(card.assigneeId)}
                        </div>
                      </div>
                    </div>
                  </article>`;
                })
                .join("")}
              ${
                col.id === "col_backlog"
                  ? `<form class="dm-composer" data-action="add-card-form">
                      <input type="text" name="title" placeholder="${esc(c.addCardPlaceholder)}" maxlength="120" />
                      <button type="submit" class="dm-btn-sm">${esc(c.addCardBtn)}</button>
                    </form>`
                  : ""
              }
            </div>
          </section>`;
        })
        .join("")}
    </div>`;
  }

  function renderCalendarView(): string {
    const allCards = Object.values(state.cards).filter((card) =>
      matchesCardFilter(state, card),
    );
    const unscheduled = allCards.filter((card) => card.dueDay === undefined);
    const days = Array.from({ length: 14 }, (_, i) => i + 10);

    return `<div class="dm-calendar">
      <aside class="dm-cal-aside">
        <h4>${esc(c.unscheduled)} (${unscheduled.length})</h4>
        <div class="dm-cal-unscheduled">
          ${unscheduled
            .map(
              (card) => `<div class="dm-cal-item">
                <div>
                  <span class="dm-key">${esc(card.issueKey)}</span>
                  <button type="button" class="dm-card-link" data-action="open-card" data-card-id="${esc(card.id)}">${esc(card.title)}</button>
                </div>
                <button type="button" class="dm-btn-xs" data-action="schedule-card" data-card-id="${esc(card.id)}" data-day="20">${esc(c.scheduleToday)}</button>
              </div>`,
            )
            .join("")}
        </div>
      </aside>
      <div class="dm-cal-grid">
        ${days
          .map((day) => {
            const dayCards = allCards.filter((card) => card.dueDay === day);
            return `<div class="dm-cal-cell ${day === 12 ? "is-today" : ""}">
              <span class="dm-cal-day">Dec ${day}</span>
              <div class="dm-cal-chips">
                ${dayCards
                  .map(
                    (card) =>
                      `<button type="button" class="dm-cal-chip" data-action="open-card" data-card-id="${esc(card.id)}"><b>${esc(card.issueKey)}</b> ${esc(card.title)}</button>`,
                  )
                  .join("")}
              </div>
            </div>`;
          })
          .join("")}
      </div>
    </div>`;
  }

  function renderTableView(): string {
    const rows = Object.values(state.cards)
      .filter((card) => matchesCardFilter(state, card))
      .map((card) => ({
        card,
        col: findCardColumn(state, card.id),
      }));

    const prioWeight: Record<DemoPriority, number> = {
      blocker: 0,
      highest: 1,
      high: 2,
      medium: 3,
      low: 4,
      lowest: 5,
    };

    rows.sort((a, b) => {
      let cmp: number;
      if (tableSort.key === "key") {
        cmp = a.card.issueKey.localeCompare(b.card.issueKey);
      } else if (tableSort.key === "title") {
        cmp = a.card.title.localeCompare(b.card.title);
      } else if (tableSort.key === "column") {
        cmp = (a.col?.title ?? "").localeCompare(b.col?.title ?? "");
      } else {
        cmp = prioWeight[a.card.priority] - prioWeight[b.card.priority];
      }
      return tableSort.asc ? cmp : -cmp;
    });

    return `<div class="dm-table-wrap">
      <table class="dm-table">
        <thead>
          <tr>
            <th><button type="button" class="dm-sort" data-action="sort-table" data-sort="key">${esc(c.tableCols.key)}</button></th>
            <th><button type="button" class="dm-sort" data-action="sort-table" data-sort="title">${esc(c.tableCols.title)}</button></th>
            <th><button type="button" class="dm-sort" data-action="sort-table" data-sort="column">${esc(c.tableCols.column)}</button></th>
            <th><button type="button" class="dm-sort" data-action="sort-table" data-sort="priority">${esc(c.tableCols.priority)}</button></th>
            <th>${esc(c.tableCols.assignee)}</th>
            <th>${esc(c.tableCols.progress)}</th>
          </tr>
        </thead>
        <tbody>
          ${rows
            .map(({ card, col }) => {
              const done = card.checklists.filter((i) => i.done).length;
              const member = state.members.find(
                (m) => m.id === card.assigneeId,
              );
              return `<tr>
                <td><span class="dm-key">${esc(card.issueKey)}</span></td>
                <td><button type="button" class="dm-card-link" data-action="open-card" data-card-id="${esc(card.id)}">${esc(card.title)}</button></td>
                <td><span class="dm-col-pill">${esc(col?.title ?? "")}</span></td>
                <td><span class="dm-prio dm-prio--${esc(card.priority)}">${esc(c.priorities[card.priority])}</span></td>
                <td>${member ? `${renderMemberAvatar(member.id)} <span>${esc(member.name)}</span>` : "—"}</td>
                <td>${card.checklists.length ? `${done}/${card.checklists.length}` : "—"}</td>
              </tr>`;
            })
            .join("")}
        </tbody>
      </table>
    </div>`;
  }

  function renderWatchView(): string {
    const totalCards = Object.keys(state.cards).length;
    const onlineMembers = state.members.filter((m) => m.online);

    return `<div class="dm-watch">
      <div class="dm-watch-kpis">
        <div class="dm-watch-kpi"><span>${esc(c.watchStats.cards)}</span><strong>${totalCards}</strong></div>
        <div class="dm-watch-kpi"><span>${esc(c.watchStats.columns)}</span><strong>${state.columns.length}</strong></div>
        <div class="dm-watch-kpi"><span>${esc(c.watchStats.online)}</span><strong>${onlineMembers.length}</strong></div>
      </div>
      <div class="dm-watch-grid">
        <aside class="dm-watch-side">
          <h4>${esc(c.watchStats.roster)}</h4>
          <ul class="dm-watch-cols">
            ${state.columns
              .map(
                (col) =>
                  `<li><span>${esc(col.title)}</span><b>${col.wipLimit !== undefined ? `${col.cardIds.length}/${col.wipLimit}` : col.cardIds.length}</b></li>`,
              )
              .join("")}
          </ul>
          <ul class="dm-watch-roster">
            ${onlineMembers
              .map(
                (m) =>
                  `<li>${renderMemberAvatar(m.id)}<span>${esc(m.name)}</span>${m.kind === "agent" ? `<span class="dm-agent-badge">${esc(m.tokenName ?? "agent")}</span>` : ""}</li>`,
              )
              .join("")}
          </ul>
        </aside>
        <div class="dm-watch-feed">
          <h4>${esc(c.watchStats.feed)}</h4>
          <ul>
            ${state.watchFeed
              .slice(0, 8)
              .map(
                (entry) => `<li>
                  <span class="dm-seq">#${entry.seq}</span>
                  <span class="dm-actor-tag dm-actor-tag--${esc(entry.actorType)}">${esc(entry.actorType)}</span>
                  <strong>${esc(entry.actorName)}</strong>
                  ${entry.tokenName ? `<span class="dm-agent-badge">${esc(entry.tokenName)}</span>` : ""}
                  <span class="dm-watch-msg">${esc(entry.summary)}</span>
                  ${entry.diff ? `<span class="dm-diff-pill">${esc(entry.diff)}</span>` : ""}
                  <span class="dm-watch-time">${esc(entry.atLabel)}</span>
                </li>`,
              )
              .join("")}
          </ul>
        </div>
      </div>
    </div>`;
  }

  function renderModal(): string {
    if (modal.kind === "none") return "";

    if (modal.kind === "card") {
      const card = state.cards[modal.cardId];
      if (!card) return "";
      const currentCol = findCardColumn(state, card.id);
      const assignee = state.members.find((m) => m.id === card.assigneeId);

      return `<div class="dm-overlay" data-action="close-modal-backdrop">
        <div class="dm-modal dm-modal--card" role="dialog" aria-modal="true" aria-label="${esc(card.issueKey)}">
          <header class="dm-modal-head">
            <div class="dm-modal-keys">
              <button type="button" class="dm-key-btn" data-action="copy-card-link" data-card-id="${esc(card.id)}">${esc(card.issueKey)} · ${esc(c.cardModal.copyLink)}</button>
              <span class="dm-prio dm-prio--${esc(card.priority)}">${esc(c.priorities[card.priority])}</span>
            </div>
            <button type="button" class="dm-close" data-action="close-modal" aria-label="${esc(c.cardModal.close)}">✕</button>
          </header>
          <h3 class="dm-modal-title">${esc(card.title)}</h3>
          <div class="dm-modal-tabs">
            <button type="button" class="${modal.tab === "details" ? "is-active" : ""}" data-action="card-tab" data-tab="details">${esc(c.cardModal.details)}</button>
            <button type="button" class="${modal.tab === "history" ? "is-active" : ""}" data-action="card-tab" data-tab="history">${esc(c.cardModal.history)} (${card.history.length})</button>
          </div>
          ${
            modal.tab === "details"
              ? `<div class="dm-modal-body">
                  <p class="dm-modal-desc">${esc(card.description)}</p>
                  <div class="dm-modal-row">
                    <span>${esc(c.cardModal.moveTo)}:</span>
                    <div class="dm-move-pills">
                      ${state.columns
                        .map((col) => {
                          const isCurrent = col.id === currentCol?.id;
                          const gate = checkMoveAllowed(state, card.id, col.id);
                          return `<button type="button" class="dm-pill-btn ${isCurrent ? "is-current" : ""} ${!isCurrent && !gate.ok ? "is-gated" : ""}" data-action="move-card" data-card-id="${esc(card.id)}" data-to-col="${esc(col.id)}" ${isCurrent ? "disabled" : ""} title="${esc(!isCurrent && !gate.ok ? gate.message : col.title)}">${esc(col.title)}</button>`;
                        })
                        .join("")}
                    </div>
                  </div>
                  ${
                    card.claimedBy
                      ? `<div class="dm-claim-box">
                          <span>${esc(c.cardModal.claimedBy)} <b>${esc(card.claimToken ?? "agent")}</b> (${card.claimMinutesLeft ?? 15}m)</span>
                          <button type="button" class="dm-btn-xs" data-action="release-claim" data-card-id="${esc(card.id)}">${esc(c.cardModal.releaseClaim)}</button>
                        </div>`
                      : ""
                  }
                  ${
                    assignee
                      ? `<div class="dm-modal-meta">${renderMemberAvatar(assignee.id)} <span>${esc(assignee.name)}</span></div>`
                      : ""
                  }
                  ${
                    card.checklists.length > 0
                      ? `<div class="dm-section">
                          <h4>${esc(c.cardModal.checklists)}</h4>
                          <ul class="dm-checklist">
                            ${card.checklists
                              .map(
                                (item) => `<li>
                                  <label>
                                    <input type="checkbox" ${item.done ? "checked" : ""} data-action="toggle-chk" data-card-id="${esc(card.id)}" data-item-id="${esc(item.id)}" />
                                    <span class="${item.done ? "is-done" : ""}">${esc(item.text)}</span>
                                  </label>
                                </li>`,
                              )
                              .join("")}
                          </ul>
                        </div>`
                      : ""
                  }
                  ${
                    card.acceptanceCriteria.length > 0 ||
                    card.definitionOfDone.length > 0
                      ? `<div class="dm-section dm-spec">
                          <h4>${esc(c.cardModal.taskSpec)}</h4>
                          ${card.acceptanceCriteria.length ? `<p class="dm-spec-label">${esc(c.cardModal.ac)}</p><ul>${card.acceptanceCriteria.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>` : ""}
                          ${card.definitionOfDone.length ? `<p class="dm-spec-label">${esc(c.cardModal.dod)}</p><ul>${card.definitionOfDone.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>` : ""}
                        </div>`
                      : ""
                  }
                  ${
                    card.blocks.length > 0 || card.blockedBy.length > 0
                      ? `<div class="dm-section">
                          <h4>${esc(c.cardModal.links)}</h4>
                          <div class="dm-links-list">
                            ${card.blocks
                              .map((tid) => state.cards[tid])
                              .filter((x): x is DemoCard => Boolean(x))
                              .map(
                                (target) =>
                                  `<button type="button" class="dm-link-row" data-action="open-card" data-card-id="${esc(target.id)}"><b>${esc(c.cardModal.blocks)}</b> ${esc(target.issueKey)} · ${esc(target.title)}</button>`,
                              )
                              .join("")}
                            ${card.blockedBy
                              .map((tid) => state.cards[tid])
                              .filter((x): x is DemoCard => Boolean(x))
                              .map(
                                (target) =>
                                  `<button type="button" class="dm-link-row is-blocked" data-action="open-card" data-card-id="${esc(target.id)}"><b>${esc(c.cardModal.blockedBy)}</b> ${esc(target.issueKey)} · ${esc(target.title)}</button>`,
                              )
                              .join("")}
                          </div>
                        </div>`
                      : ""
                  }
                  <div class="dm-section">
                    <h4>${esc(c.cardModal.comments)}</h4>
                    ${
                      card.comments.length === 0
                        ? `<p class="dm-muted">${esc(c.cardModal.noComments)}</p>`
                        : `<ul class="dm-comments">
                            ${card.comments
                              .map((cmt) => {
                                const author = state.members.find(
                                  (m) => m.id === cmt.authorId,
                                );
                                return `<li>
                                  <div class="dm-cmt-head">
                                    <strong>${esc(author?.name ?? "Agent")}</strong>
                                    <span class="dm-kind-pill">${esc(cmt.kind)}</span>
                                    ${cmt.edited ? `<span class="dm-muted">${esc(c.cardModal.edited)}</span>` : ""}
                                    <span class="dm-muted">${esc(cmt.atLabel)}</span>
                                  </div>
                                  <p>${esc(cmt.text)}</p>
                                </li>`;
                              })
                              .join("")}
                          </ul>`
                    }
                  </div>
                </div>`
              : `<ul class="dm-history-list">
                  ${card.history
                    .map(
                      (h) => `<li>
                        <span class="dm-actor-tag dm-actor-tag--${esc(h.actorType)}">${esc(h.actorType)}</span>
                        <strong>${esc(h.actorName)}</strong>
                        <span>${esc(h.summary)}</span>
                        ${h.diff ? `<span class="dm-diff-pill">${esc(h.diff)}</span>` : ""}
                        <span class="dm-muted">${esc(h.atLabel)}</span>
                      </li>`,
                    )
                    .join("")}
                </ul>`
          }
        </div>
      </div>`;
    }

    if (modal.kind === "agents") {
      const pendingApprovals = state.approvals.filter(
        (a) => a.status === "pending",
      );
      return `<div class="dm-overlay" data-action="close-modal-backdrop">
        <div class="dm-modal" role="dialog" aria-modal="true" aria-label="${esc(c.agentsModal.title)}">
          <header class="dm-modal-head">
            <h3>${esc(c.agentsModal.title)}</h3>
            <button type="button" class="dm-close" data-action="close-modal" aria-label="${esc(c.cardModal.close)}">✕</button>
          </header>
          <div class="dm-modal-tabs">
            <button type="button" class="${modal.tab === "inbox" ? "is-active" : ""}" data-action="agents-tab" data-tab="inbox">${esc(c.agentsModal.inbox)} (${pendingApprovals.length})</button>
            <button type="button" class="${modal.tab === "live" ? "is-active" : ""}" data-action="agents-tab" data-tab="live">${esc(c.agentsModal.live)} (${state.sessions.length})</button>
            <button type="button" class="${modal.tab === "runs" ? "is-active" : ""}" data-action="agents-tab" data-tab="runs">${esc(c.agentsModal.runs)} (${state.runs.length})</button>
          </div>
          <div class="dm-modal-body">
            ${
              modal.tab === "inbox"
                ? pendingApprovals.length === 0
                  ? `<p class="dm-muted">${esc(c.agentsModal.emptyApprovals)}</p>`
                  : pendingApprovals
                      .map(
                        (a) => `<div class="dm-approval-card">
                          <div class="dm-approval-top">
                            <strong>${esc(a.title)}</strong>
                            <span class="dm-pill dm-pill--danger">${esc(a.risk)}</span>
                          </div>
                          <code>${esc(a.commandSummary)}</code>
                          <div class="dm-approval-meta">${esc(a.planHash)} · ${esc(a.tokenName)} · TTL ${a.ttlMinutes}m</div>
                          <div class="dm-approval-actions">
                            <button type="button" class="dm-btn-sm dm-btn-primary" data-action="decide-approval" data-id="${esc(a.id)}" data-decision="approved">${esc(c.agentsModal.approve)}</button>
                            <button type="button" class="dm-btn-sm" data-action="decide-approval" data-id="${esc(a.id)}" data-decision="rejected">${esc(c.agentsModal.reject)}</button>
                          </div>
                        </div>`,
                      )
                      .join("")
                : modal.tab === "live"
                  ? `<div class="dm-live-pane">
                      <button type="button" class="dm-btn-sm ${state.agentsPaused ? "dm-btn-primary" : "dm-btn-danger"}" data-action="toggle-pause">
                        ${esc(state.agentsPaused ? c.agentsModal.resumeBoard : c.agentsModal.pauseBoard)}
                      </button>
                      <ul class="dm-session-list">
                        ${state.sessions
                          .map(
                            (s) => `<li>
                              <div>
                                <strong>${esc(s.name)}</strong>
                                <span class="dm-agent-badge">${esc(s.tokenName)}</span>
                              </div>
                              <div class="dm-muted">${esc(s.status)} · ${esc(s.currentCardKey ?? "—")} · ${esc(c.agentsModal.heartbeat)} ${s.heartbeatSecondsAgo}s</div>
                            </li>`,
                          )
                          .join("")}
                      </ul>
                    </div>`
                  : `<ul class="dm-run-list">
                      ${state.runs
                        .map(
                          (r) => `<li>
                            <div>
                              <strong>#${r.seq} · ${esc(r.kind)}</strong>
                              <span class="dm-agent-badge">${esc(r.tokenName)}</span>
                              <p>${esc(r.summary)}</p>
                            </div>
                            ${
                              r.status === "applied" && r.revertCardId
                                ? `<button type="button" class="dm-btn-xs" data-action="revert-run" data-id="${esc(r.id)}">${esc(c.agentsModal.revert)}</button>`
                                : `<span class="dm-muted">${esc(r.status === "reverted" ? c.agentsModal.reverted : r.status)}</span>`
                            }
                          </li>`,
                        )
                        .join("")}
                    </ul>`
            }
          </div>
        </div>
      </div>`;
    }

    if (modal.kind === "workflow") {
      return `<div class="dm-overlay" data-action="close-modal-backdrop">
        <div class="dm-modal" role="dialog" aria-modal="true" aria-label="${esc(c.workflowModal.title)}">
          <header class="dm-modal-head">
            <h3>${esc(c.workflowModal.title)}</h3>
            <button type="button" class="dm-close" data-action="close-modal" aria-label="${esc(c.cardModal.close)}">✕</button>
          </header>
          <div class="dm-wf-bar">
            <label class="dm-switch-label">
              <input type="checkbox" ${state.workflowEnabled ? "checked" : ""} data-action="toggle-workflow" />
              <span>${esc(c.workflowModal.toggle)}</span>
            </label>
            <p class="dm-muted">${esc(c.workflowModal.hint)}</p>
          </div>
          <div class="dm-modal-tabs">
            <button type="button" class="${modal.tab === "rules" ? "is-active" : ""}" data-action="wf-tab" data-tab="rules">${esc(c.workflowModal.rules)}</button>
            <button type="button" class="${modal.tab === "matrix" ? "is-active" : ""}" data-action="wf-tab" data-tab="matrix">${esc(c.workflowModal.matrix)}</button>
          </div>
          <div class="dm-modal-body">
            ${
              modal.tab === "rules"
                ? `<ul class="dm-wf-rules">
                    <li><span>Backlog → Done</span><b>✕ ${esc(c.workflowModal.gateNoJump)}</b></li>
                    <li><span>Review → Done</span><b>✓ ${esc(c.workflowModal.gateDone)}</b></li>
                    <li><span>In Progress → Review</span><b>✓ ADMIN / MEMBER</b></li>
                  </ul>`
                : `<table class="dm-matrix">
                    <thead>
                      <tr>
                        <th>${esc(c.workflowModal.from)} \\ ${esc(c.workflowModal.to)}</th>
                        ${state.columns.map((col) => `<th>${esc(col.title)}</th>`).join("")}
                      </tr>
                    </thead>
                    <tbody>
                      ${state.columns
                        .map(
                          (fromCol) => `<tr>
                            <th>${esc(fromCol.title)}</th>
                            ${state.columns
                              .map((toCol) => {
                                if (fromCol.id === toCol.id)
                                  return "<td>—</td>";
                                if (
                                  state.workflowEnabled &&
                                  fromCol.id === "col_backlog" &&
                                  toCol.id === "col_done"
                                ) {
                                  return `<td class="is-no">✕</td>`;
                                }
                                if (toCol.id === "col_done") {
                                  return `<td class="is-cond">✓*</td>`;
                                }
                                return `<td class="is-yes">✓</td>`;
                              })
                              .join("")}
                          </tr>`,
                        )
                        .join("")}
                    </tbody>
                  </table>`
            }
          </div>
        </div>
      </div>`;
    }

    if (modal.kind === "inbox") {
      const currentTab = modal.tab;
      const items = state.inbox.filter(
        (item) => currentTab === "all" || item.category === currentTab,
      );
      return `<div class="dm-overlay" data-action="close-modal-backdrop">
        <div class="dm-modal" role="dialog" aria-modal="true" aria-label="${esc(c.inboxModal.title)}">
          <header class="dm-modal-head">
            <h3>${esc(c.inboxModal.title)}</h3>
            <div class="dm-inbox-head-actions">
              <button type="button" class="dm-btn-xs" data-action="mark-inbox-read">${esc(c.inboxModal.markAll)}</button>
              <button type="button" class="dm-close" data-action="close-modal" aria-label="${esc(c.cardModal.close)}">✕</button>
            </div>
          </header>
          <div class="dm-modal-tabs">
            ${(["all", "mentions", "approvals", "invitations"] as const)
              .map(
                (tab) =>
                  `<button type="button" class="${currentTab === tab ? "is-active" : ""}" data-action="inbox-tab" data-tab="${tab}">${esc(c.inboxModal[tab])}</button>`,
              )
              .join("")}
          </div>
          <div class="dm-modal-body">
            ${
              items.length === 0
                ? `<p class="dm-muted">${esc(c.inboxModal.empty)}</p>`
                : `<ul class="dm-inbox-list">
                    ${items
                      .map(
                        (
                          item,
                        ) => `<li class="${item.unread ? "is-unread" : ""}">
                          <button type="button" class="dm-inbox-row" data-action="open-inbox-item" data-id="${esc(item.id)}">
                            <strong>${esc(item.title)}</strong>
                            <span>${esc(item.body)}</span>
                            <small>${esc(item.atLabel)}</small>
                          </button>
                        </li>`,
                      )
                      .join("")}
                  </ul>`
            }
          </div>
        </div>
      </div>`;
    }

    // Command palette (`Ctrl/Cmd+K` and `>`)
    const q = modal.query.trim();
    const isCmd = q.startsWith(">");
    const term = (isCmd ? q.slice(1) : q).trim().toLowerCase();
    const cmds = [
      { id: "cmd_watch", label: `> ${c.views.watch}` },
      { id: "cmd_board", label: `> ${c.views.board}` },
      { id: "cmd_compact", label: `> ${c.compactBtn}` },
      { id: "cmd_agent", label: `> ${c.runAgent}` },
      { id: "cmd_wf", label: `> ${c.workflowBtn}` },
    ].filter((item) => !term || item.label.toLowerCase().includes(term));

    const matchedCards = isCmd
      ? []
      : Object.values(state.cards).filter((card) => {
          if (!term) return true;
          const hay =
            `${card.issueKey} ${card.title} ${card.comments.map((x) => x.text).join(" ")}`.toLowerCase();
          return hay.includes(term);
        });

    return `<div class="dm-overlay" data-action="close-modal-backdrop">
      <div class="dm-modal dm-modal--palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <div class="dm-palette-head">
          <input type="text" class="dm-palette-input" data-palette-input value="${esc(modal.query)}" placeholder="${esc(c.paletteModal.placeholder)}" />
          <button type="button" class="dm-close" data-action="close-modal" aria-label="${esc(c.cardModal.close)}">✕</button>
        </div>
        <div class="dm-modal-body">
          ${
            cmds.length > 0
              ? `<div class="dm-palette-group">
                  <h4>${esc(c.paletteModal.commandsTitle)}</h4>
                  ${cmds
                    .map(
                      (cmd) =>
                        `<button type="button" class="dm-palette-row" data-action="run-palette-cmd" data-cmd="${esc(cmd.id)}">${esc(cmd.label)}</button>`,
                    )
                    .join("")}
                </div>`
              : ""
          }
          ${
            matchedCards.length > 0
              ? `<div class="dm-palette-group">
                  <h4>${esc(c.paletteModal.cardsTitle)}</h4>
                  ${matchedCards
                    .slice(0, 6)
                    .map(
                      (card) =>
                        `<button type="button" class="dm-palette-row" data-action="open-card" data-card-id="${esc(card.id)}"><b>${esc(card.issueKey)}</b> <span>${esc(card.title)}</span></button>`,
                    )
                    .join("")}
                </div>`
              : ""
          }
          ${
            cmds.length === 0 && matchedCards.length === 0
              ? `<p class="dm-muted">${esc(c.paletteModal.empty)}</p>`
              : ""
          }
        </div>
      </div>
    </div>`;
  }

  function render(): void {
    const pendingCount = state.approvals.filter(
      (a) => a.status === "pending",
    ).length;
    const unreadInbox = state.inbox.filter((i) => i.unread).length;

    root.innerHTML = `
      <div class="dm-shell">
        <div class="dm-chrome">
          <div class="dm-chrome-left">
            <span class="dm-board-pill">
              <span class="dm-board-dot"></span>
              <strong>${esc(c.boardName)}</strong>
            </span>
            <div class="dm-presence" aria-label="Online members">
              ${state.members
                .filter((m) => m.online)
                .map((m) => renderMemberAvatar(m.id))
                .join("")}
            </div>
          </div>
          <div class="dm-chrome-right">
            <button type="button" class="dm-tool-btn" data-action="open-palette">⌘K ${esc(c.searchBtn)}</button>
            <button type="button" class="dm-tool-btn" data-action="open-workflow">${esc(c.workflowBtn)}</button>
            <button type="button" class="dm-tool-btn" data-action="open-agents">
              ${esc(c.agentsBtn)}
              ${pendingCount > 0 ? `<span class="dm-badge-count">${pendingCount}</span>` : ""}
            </button>
            <button type="button" class="dm-tool-btn" data-action="open-inbox">
              ${esc(c.inboxBtn)}
              ${unreadInbox > 0 ? `<span class="dm-badge-count">${unreadInbox}</span>` : ""}
            </button>
            <button type="button" class="dm-tool-btn" data-action="undo" ${state.undoStack.length === 0 ? "disabled" : ""}>↶ ${esc(c.undo)}</button>
            <button type="button" class="dm-tool-btn" data-action="redo" ${state.redoStack.length === 0 ? "disabled" : ""}>↷ ${esc(c.redo)}</button>
            <button type="button" class="dm-tool-btn" data-action="reset">${esc(c.reset)}</button>
          </div>
        </div>

        <div class="dm-toolbar">
          <div class="dm-tabs" role="tablist">
            ${(["board", "calendar", "table", "watch"] as const)
              .map(
                (v) =>
                  `<button type="button" role="tab" aria-selected="${String(state.view === v)}" class="dm-tab ${state.view === v ? "is-active" : ""}" data-action="set-view" data-view="${v}">${esc(c.views[v])}</button>`,
              )
              .join("")}
          </div>

          <div class="dm-filters">
            <input type="search" class="dm-filter-input" data-filter-input value="${esc(state.filter.query)}" placeholder="${esc(c.filterPlaceholder)}" />
            <button type="button" class="dm-chip ${state.filter.onlyBlocked ? "is-active" : ""}" data-action="toggle-filter" data-filter="blocked">${esc(c.chipBlocked)}</button>
            <button type="button" class="dm-chip ${state.filter.onlyClaimed ? "is-active" : ""}" data-action="toggle-filter" data-filter="claimed">${esc(c.chipClaimed)}</button>
            <button type="button" class="dm-chip ${state.filter.epicId ? "is-active" : ""}" data-action="toggle-filter" data-filter="epic">${esc(c.chipEpic)}</button>
            <button type="button" class="dm-chip ${state.bulkMode ? "is-active" : ""}" data-action="toggle-bulk">${esc(c.selectBtn)}</button>
            <button type="button" class="dm-chip ${state.compact ? "is-active" : ""}" data-action="toggle-compact">${esc(c.compactBtn)}</button>
          </div>

          <div class="dm-swarm-bar">
            <label class="dm-select-wrap">
              <span>${esc(c.bgLabel)}</span>
              <select data-action="set-bg">
                ${(["flat", "paper", "dots", "grid", "concentric"] as const)
                  .map(
                    (bg) =>
                      `<option value="${bg}" ${state.background === bg ? "selected" : ""}>${esc(c.backgrounds[bg])}</option>`,
                  )
                  .join("")}
              </select>
            </label>
            <label class="dm-select-wrap">
              <span>${esc(c.colStyleLabel)}</span>
              <select data-action="set-col-style">
                ${(
                  ["signature", "rail", "left", "wash", "glow", "band"] as const
                )
                  .map(
                    (st) =>
                      `<option value="${st}" ${state.columnStyle === st ? "selected" : ""}>${esc(c.colStyles[st])}</option>`,
                  )
                  .join("")}
              </select>
            </label>
            <button type="button" class="dm-btn-sm dm-btn-primary" data-action="run-agent">${esc(c.runAgent)}</button>
            <button type="button" class="dm-btn-sm ${state.agentsPaused ? "dm-btn-danger" : ""}" data-action="toggle-pause">
              ${esc(state.agentsPaused ? c.resumeAgents : c.pauseAgents)}
            </button>
          </div>
        </div>

        ${
          state.agentsPaused
            ? `<div class="dm-pause-banner">${esc(c.pausedBanner)}</div>`
            : ""
        }

        <div class="dm-canvas dm-bg--${esc(state.background)}">
          ${
            state.view === "board"
              ? renderBoardView()
              : state.view === "calendar"
                ? renderCalendarView()
                : state.view === "table"
                  ? renderTableView()
                  : renderWatchView()
          }
          ${
            state.bulkMode && state.selectedCardIds.length > 0
              ? `<div class="dm-bulk-bar">
                  <strong>${state.selectedCardIds.length} ${esc(c.bulkSelected)}</strong>
                  <button type="button" class="dm-btn-sm dm-btn-primary" data-action="bulk-move-review">${esc(c.bulkMoveReview)}</button>
                  <button type="button" class="dm-btn-sm" data-action="bulk-clear">${esc(c.bulkClear)}</button>
                </div>`
              : ""
          }
          <div class="dm-toast-wrap" data-demo-toast hidden></div>
        </div>

        <div class="dm-wire">
          <button type="button" class="dm-wire-toggle" data-action="toggle-wire" aria-expanded="${String(cmdLogOpen)}">
            <span><strong>${esc(c.cmdLogTitle)}</strong> · <code>${esc(state.lastCommand.endpoint)}</code> · <em class="dm-wire-status">${esc(state.lastCommand.status)}</em></span>
            <span class="dm-muted">${esc(c.cmdLogHint)} ${cmdLogOpen ? "▾" : "▸"}</span>
          </button>
          ${
            cmdLogOpen
              ? `<div class="dm-wire-body">
                  <pre><code>${esc(JSON.stringify(state.lastCommand.request, null, 2))}</code></pre>
                  <pre><code>${esc(JSON.stringify(state.lastCommand.response, null, 2))}</code></pre>
                </div>`
              : ""
          }
        </div>

        ${renderModal()}
      </div>
    `;
    renderToast();
    if (modal.kind === "palette") {
      const input = root.querySelector<HTMLInputElement>(
        "[data-palette-input]",
      );
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }
  }

  root.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (!actionEl) return;
    const action = actionEl.dataset.action;

    if (action === "close-modal-backdrop") {
      if (target === actionEl) {
        modal = { kind: "none" };
        render();
      }
      return;
    }
    if (action === "close-modal") {
      modal = { kind: "none" };
      render();
      return;
    }
    if (action === "set-view") {
      state.view = (actionEl.dataset.view as DemoView) ?? "board";
      render();
      return;
    }
    if (action === "toggle-epic") {
      state.epicExpanded = !state.epicExpanded;
      render();
      return;
    }
    if (action === "toggle-compact") {
      state.compact = !state.compact;
      render();
      return;
    }
    if (action === "toggle-bulk") {
      state.bulkMode = !state.bulkMode;
      if (!state.bulkMode) state.selectedCardIds = [];
      render();
      return;
    }
    if (action === "toggle-select") {
      const cid = actionEl.dataset.cardId;
      if (!cid) return;
      state.selectedCardIds = state.selectedCardIds.includes(cid)
        ? state.selectedCardIds.filter((x) => x !== cid)
        : [...state.selectedCardIds, cid];
      render();
      return;
    }
    if (action === "bulk-move-review") {
      const res = applyBulkMove(state, "col_review");
      showToast(res.message, res.ok ? "ok" : "warn");
      render();
      return;
    }
    if (action === "bulk-clear") {
      state.selectedCardIds = [];
      render();
      return;
    }
    if (action === "toggle-filter") {
      const kind = actionEl.dataset.filter;
      if (kind === "blocked")
        state.filter.onlyBlocked = !state.filter.onlyBlocked;
      if (kind === "claimed")
        state.filter.onlyClaimed = !state.filter.onlyClaimed;
      if (kind === "epic") {
        state.filter.epicId = state.filter.epicId ? null : "epic_1";
      }
      render();
      return;
    }
    if (action === "move-card") {
      const cardId = actionEl.dataset.cardId;
      const toCol = actionEl.dataset.toCol;
      if (!cardId || !toCol) return;
      const res = moveCard(state, cardId, toCol);
      showToast(res.message, res.ok ? "ok" : "warn");
      render();
      return;
    }
    if (action === "open-card") {
      const cardId = actionEl.dataset.cardId;
      if (!cardId || !state.cards[cardId]) return;
      modal = { kind: "card", cardId, tab: "details" };
      render();
      return;
    }
    if (action === "card-tab" && modal.kind === "card") {
      modal = {
        ...modal,
        tab: actionEl.dataset.tab === "history" ? "history" : "details",
      };
      render();
      return;
    }
    if (action === "copy-card-link") {
      const cardId = actionEl.dataset.cardId ?? "";
      const url = `${location.origin}/board/brd_launch?card=${cardId}`;
      navigator.clipboard?.writeText(url).catch(() => {});
      showToast(`${c.cardModal.copied}: ?card=${cardId}`, "ok");
      return;
    }
    if (action === "release-claim") {
      const cardId = actionEl.dataset.cardId;
      const card = cardId ? state.cards[cardId] : undefined;
      if (card) {
        card.claimedBy = undefined;
        card.claimToken = undefined;
        card.claimMinutesLeft = undefined;
        showToast(`${card.issueKey} claim released`, "ok");
        render();
      }
      return;
    }
    if (action === "toggle-chk") {
      const cardId = actionEl.dataset.cardId;
      const itemId = actionEl.dataset.itemId;
      if (!cardId || !itemId) return;
      const res = toggleChecklistItem(state, cardId, itemId);
      showToast(res.message, res.ok ? "ok" : "warn");
      render();
      return;
    }
    if (action === "schedule-card") {
      const cardId = actionEl.dataset.cardId;
      const day = Number(actionEl.dataset.day ?? 20);
      if (!cardId) return;
      const res = scheduleCardDay(state, cardId, day);
      showToast(res.message, res.ok ? "ok" : "warn");
      render();
      return;
    }
    if (action === "sort-table") {
      const key = (actionEl.dataset.sort as typeof tableSort.key) ?? "key";
      tableSort =
        tableSort.key === key
          ? { key, asc: !tableSort.asc }
          : { key, asc: true };
      render();
      return;
    }
    if (action === "undo") {
      const res = undoDemo(state);
      showToast(res.message, res.ok ? "ok" : "warn");
      render();
      return;
    }
    if (action === "redo") {
      const res = redoDemo(state);
      showToast(res.message, res.ok ? "ok" : "warn");
      render();
      return;
    }
    if (action === "reset") {
      state = createInitialDemoState(lang);
      modal = { kind: "none" };
      showToast(lang === "ru" ? "Демо сброшено" : "Demo reset", "ok");
      render();
      return;
    }
    if (action === "run-agent") {
      const res = runNextAgentStep(state);
      showToast(res.message, res.ok ? "ok" : "warn");
      render();
      return;
    }
    if (action === "toggle-pause") {
      const res = toggleAgentsPaused(state);
      showToast(res.message, state.agentsPaused ? "warn" : "ok");
      render();
      return;
    }
    if (action === "open-agents") {
      modal = { kind: "agents", tab: "inbox" };
      render();
      return;
    }
    if (action === "agents-tab" && modal.kind === "agents") {
      const tab = actionEl.dataset.tab as "inbox" | "live" | "runs";
      modal = { kind: "agents", tab: tab ?? "inbox" };
      render();
      return;
    }
    if (action === "decide-approval") {
      const id = actionEl.dataset.id ?? "";
      const decision =
        actionEl.dataset.decision === "rejected" ? "rejected" : "approved";
      const res = decideApproval(state, id, decision);
      showToast(res.message, res.ok ? "ok" : "warn");
      render();
      return;
    }
    if (action === "revert-run") {
      const id = actionEl.dataset.id ?? "";
      const res = revertAgentRun(state, id);
      showToast(res.message, res.ok ? "ok" : "warn");
      render();
      return;
    }
    if (action === "open-workflow") {
      modal = { kind: "workflow", tab: "rules" };
      render();
      return;
    }
    if (action === "wf-tab" && modal.kind === "workflow") {
      modal = {
        kind: "workflow",
        tab: actionEl.dataset.tab === "matrix" ? "matrix" : "rules",
      };
      render();
      return;
    }
    if (action === "toggle-workflow") {
      state.workflowEnabled = !state.workflowEnabled;
      render();
      return;
    }
    if (action === "open-palette") {
      modal = { kind: "palette", query: "" };
      render();
      return;
    }
    if (action === "run-palette-cmd") {
      const cmd = actionEl.dataset.cmd;
      modal = { kind: "none" };
      if (cmd === "cmd_watch") state.view = "watch";
      if (cmd === "cmd_board") state.view = "board";
      if (cmd === "cmd_compact") state.compact = !state.compact;
      if (cmd === "cmd_agent") {
        const res = runNextAgentStep(state);
        showToast(res.message, res.ok ? "ok" : "warn");
      }
      if (cmd === "cmd_wf") modal = { kind: "workflow", tab: "rules" };
      render();
      return;
    }
    if (action === "open-inbox") {
      modal = { kind: "inbox", tab: "all" };
      render();
      return;
    }
    if (action === "inbox-tab" && modal.kind === "inbox") {
      const tab = actionEl.dataset.tab as
        "all" | "mentions" | "approvals" | "invitations";
      modal = { kind: "inbox", tab: tab ?? "all" };
      render();
      return;
    }
    if (action === "mark-inbox-read") {
      for (const item of state.inbox) item.unread = false;
      render();
      return;
    }
    if (action === "open-inbox-item") {
      const item = state.inbox.find((i) => i.id === actionEl.dataset.id);
      if (item) {
        item.unread = false;
        if (item.approvalId) modal = { kind: "agents", tab: "inbox" };
        else if (item.cardId && state.cards[item.cardId]) {
          modal = { kind: "card", cardId: item.cardId, tab: "details" };
        }
        render();
      }
      return;
    }
    if (action === "toggle-wire") {
      cmdLogOpen = !cmdLogOpen;
      render();
    }
  });

  root.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLSelectElement)) return;
    if (target.dataset.action === "set-bg") {
      state.background = target.value as DemoBackground;
      render();
    } else if (target.dataset.action === "set-col-style") {
      state.columnStyle = target.value as DemoColumnStyle;
      render();
    }
  });

  root.addEventListener("input", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.matches("[data-filter-input]")) {
      state.filter.query = target.value;
      const cursor = target.selectionStart ?? target.value.length;
      render();
      const fresh = root.querySelector<HTMLInputElement>("[data-filter-input]");
      if (fresh) {
        fresh.focus();
        fresh.setSelectionRange(cursor, cursor);
      }
    } else if (
      target.matches("[data-palette-input]") &&
      modal.kind === "palette"
    ) {
      modal = { kind: "palette", query: target.value };
      render();
    }
  });

  root.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.dataset.action === "add-card-form") {
      event.preventDefault();
      const input = form.querySelector<HTMLInputElement>('input[name="title"]');
      const res = addDemoCard(state, "col_backlog", input?.value ?? "");
      showToast(res.message, res.ok ? "ok" : "warn");
      render();
    }
  });

  root.addEventListener("dragstart", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const cardEl = target.closest<HTMLElement>("[data-card-id]");
    draggedCardId = cardEl?.dataset.cardId ?? null;
  });

  root.addEventListener("dragover", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const colEl = target.closest<HTMLElement>("[data-drop-col]");
    if (colEl && draggedCardId) {
      event.preventDefault();
      colEl.classList.add("is-drag-over");
    }
  });

  root.addEventListener("dragleave", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const colEl = target.closest<HTMLElement>("[data-drop-col]");
    if (colEl) colEl.classList.remove("is-drag-over");
  });

  root.addEventListener("drop", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const colEl = target.closest<HTMLElement>("[data-drop-col]");
    if (colEl && draggedCardId) {
      event.preventDefault();
      colEl.classList.remove("is-drag-over");
      const toCol = colEl.dataset.dropCol;
      if (toCol) {
        const res = moveCard(state, draggedCardId, toCol);
        showToast(res.message, res.ok ? "ok" : "warn");
        draggedCardId = null;
        render();
      }
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && modal.kind !== "none") {
      modal = { kind: "none" };
      render();
    }
  });

  render();
}

document.querySelectorAll<HTMLElement>("[data-demo-root]").forEach(mountDemo);
