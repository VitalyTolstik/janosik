/**
 * Marketing-site UI strings. English is the source of truth for the key set —
 * the Russian dictionary is typed against it, so a missing translation is a
 * compile error (and a failing test).
 */
export const languages = { en: "English", ru: "Русский" } as const;
export type Lang = keyof typeof languages;
export const defaultLang: Lang = "en";

const en = {
  "a11y.skip": "Skip to content",

  "nav.label": "Main navigation",
  "nav.demo": "Live demo",
  "nav.features": "Features",
  "nav.pricing": "Pricing",
  "nav.docs": "Docs",
  "nav.github": "GitHub",

  "cta.signin": "Sign in",
  "cta.signup": "Create account",
  "cta.demo": "Try live demo",
  "cta.primary": "Start self-hosting",
  "cta.secondary": "View on GitHub",

  "theme.toggle": "Toggle color theme",
  "lang.switch": "Switch language",

  "seo.home.title": "Janosik — self-hosted Kanban for teams & AI agent swarms",
  "seo.home.description":
    "A self-hosted Kanban workspace for human teams and AI agents. Four views, board epics, workflow gates, 87 MCP tools, approval queues, personal inbox, and 50-step inverse undo under AGPL-3.0.",
  "seo.pricing.title":
    "Pricing — free self-hosted edition, cloud not yet available",
  "seo.pricing.description":
    "Janosik is free to self-host under the AGPL-3.0 license. The managed cloud is not available yet. Run it on your own server.",
  "breadcrumb.home": "Home",

  "home.hero.badge": "v0.3.0 · MCP 0.6.0 (87 tools) · AGPL-3.0",
  "home.hero.title":
    "The self-hosted Kanban where humans and AI agents ship together.",
  "home.hero.lead":
    "Four synchronized views, board epics, strict workflow gates, and 87 MCP tools with human-in-the-loop approvals. One pure reducer powers both the browser PWA and the PostgreSQL command log.",
  "home.hero.note":
    "Free and open source (AGPL-3.0). Zero telemetry. Your data stays on your server.",
  "home.hero.stat1.val": "87",
  "home.hero.stat1.lbl": "MCP tools in 16 groups",
  "home.hero.stat2.val": "4",
  "home.hero.stat2.lbl": "Board, Calendar, Table & Watch",
  "home.hero.stat3.val": "50×",
  "home.hero.stat3.lbl": "Deterministic inverse undo",
  "home.hero.stat4.val": "1,000",
  "home.hero.stat4.lbl": "Virtualized cards per column",

  "demo.eyebrow": "Interactive workspace",
  "demo.title": "Try Janosik right in your browser",
  "demo.lead":
    "Switch between all four views, inspect epics and JC-001 card specs, test workflow gates & WIP limits, trigger autonomous agent steps, approve plans, or hit the pause kill switch.",
  "demo.hintsLabel": "Suggested interactions",
  "demo.hint1": "Drag cards or click → to test workflow & WIP guards",
  "demo.hint2": "Click “Run agent step” to watch claims & 409 approvals",
  "demo.hint3": "Open ⌘K Search, Workflow Matrix, or Watch feed",
  "demo.loading": "Loading interactive Janosik workspace…",

  "home.slot.board": "The Janosik board: columns of draggable cards",
  "home.slot.realtime": "Two teammates editing the same board at once",
  "home.slot.cards": "A card with a checklist, labels and an attachment",
  "home.slot.sharing": "Sharing a board with a read-only link",
  "home.slot.selfhost": "Self-hosting Janosik with Docker Compose",
  "home.slot.swarm": "A swarm of AI agents moving cards across a Janosik board",
  "home.slot.watch":
    "The watch view: a live activity feed as the board changes",

  "features.eyebrow": "Everything inside Janosik v0.3",
  "features.title": "Built for real engineering teams and agent fleets",
  "features.lead":
    "Explore every surface across the PWA, shared reducer, NestJS backend, MCP server, and 8-hub admin console.",

  "features.tab.board": "Views, Epics & Keys",
  "features.tab.cards": "Cards & Workflow",
  "features.tab.agents": "MCP & Agent Fleet",
  "features.tab.collab": "Control, Inbox & Shares",
  "features.tab.platform": "Admin, Scale & Security",

  "features.panel.board.title":
    "Four synchronized views, Backlog epics, and human card keys",
  "features.panel.board.lead":
    "Switch seamlessly between Kanban, Calendar, Table, and Watch without losing filters or URL deep links. Virtualized windows handle 1,000 cards per column smoothly.",
  "features.panel.board.c1.title": "Kanban, Calendar, Table & Watch",
  "features.panel.board.c1.body":
    "Drag cards and columns with @dnd-kit, reschedule deadlines on Month/Week calendars, inline-edit a sortable Table, or monitor live from → to diffs in Watch.",
  "features.panel.board.c2.title": "Board Epics & JC-001 Keys",
  "features.panel.board.c2.body":
    "Group Backlog work under Epics (EP-1) with cross-column progress bars, and reference any card by its immutable human key (JC-001) across search and deep links.",
  "features.panel.board.c3.title": "Saved Views, Bulk Actions & > Palette",
  "features.panel.board.c3.body":
    "Save faceted filter presets per board, bulk-move/label/assign up to 100 selected cards, and press Ctrl/Cmd+K or > to jump boards, views, comments, and files.",
  "features.panel.board.c4.title": "9 Column Styles & 5 Backdrops",
  "features.panel.board.c4.body":
    "Customize column accents (rail, wash, glow, glass, band, signature), backdrop blur, Solid/Paper/Dots/Grid/Concentric canvases, and 1-line Simplify card density.",

  "features.panel.cards.title":
    "Rich task contracts, dependency graphs, and strict column gates",
  "features.panel.cards.lead":
    "Every card is a structured workspace with 64k Markdown, typed checklists, media uploads, cycle-checked blockers, and admin-defined workflow rules.",
  "features.panel.cards.c1.title": "WYSIWYG 64k Docs & Video Media",
  "features.panel.cards.c1.body":
    "Edit rich Markdown with MDXEditor, paste images or files straight from the clipboard (25 MB/file), transcode videos to H.264 MP4, and recover detached files.",
  "features.panel.cards.c2.title": "Priorities, Links & Task Specs",
  "features.panel.cards.c2.body":
    "Set 6 Jira-style priorities, 14 label colors, solid/gradient covers, cycle-checked blocks/relates_to/duplicates links, plus machine-readable Acceptance Criteria & DoD.",
  "features.panel.cards.c3.title": "Column Rail & Matrix Workflow",
  "features.panel.cards.c3.body":
    "Restrict column transitions by role (ADMIN/MEMBER) and card conditions (assignee, due date, description, checklists done). Refused moves return 409 workflow with reasons.",
  "features.panel.cards.c4.title": "Archive & Recently Deleted",
  "features.panel.cards.c4.body":
    "Archive individual cards or entire columns with WIP-aware restore, and recover soft-deleted cards, columns, comments, and attachments inside the retention window.",

  "features.panel.agents.title":
    "87 MCP tools, Streamable HTTP gateway, and self-healing leases",
  "features.panel.agents.lead":
    "Connect Claude, Cursor, VS Code, opencode, or Codex via stdio or a shared HTTP gateway that hosts hundreds of sessions in one Node process.",
  "features.panel.agents.c1.title": "@janosik/mcp 0.6.0 (16 Tool Groups)",
  "features.panel.agents.c1.body":
    "Full coverage for boards, epics, columns, cards, checklists, links, comments, attachments, sessions, approvals, dry-run plans, and runs — plus --read-only & toolset gating.",
  "features.panel.agents.c2.title": "Zero-Polling Work & Claim Leases",
  "features.panel.agents.c2.body":
    "Agents call janosik_list_ready_cards or long-poll janosik_wait_for_work, then claim tasks with 1m–24h auto-expiring leases so crashed workers never strand cards.",
  "features.panel.agents.c3.title": "Dry-Run Plans & Atomic Batches",
  "features.panel.agents.c3.body":
    "Preview up to 100 commands with janosik_plan_changes to inspect diffs, warnings, and a canonical planHash before applying atomically under one board lock.",
  "features.panel.agents.c4.title": "Scoped jnk_ Keys & Rate Queues",
  "features.panel.agents.c4.body":
    "Issue keys with Observer, Worker, Reviewer, Admin, or Trusted CI presets, board pinning, read-only locks, and queued per-board/token/session rate budgets.",

  "features.panel.collab.title":
    "Human-in-the-loop governance, Personal Inbox, and live sharing",
  "features.panel.collab.lead":
    "Give agents autonomy without giving up control: approve risky plans, pause fleets in one click, collaborate over SSE, and publish live or immutable snapshot links.",
  "features.panel.collab.c1.title": "Agent Control & Approval Queue",
  "features.panel.collab.c1.body":
    "Manage global /agents or board-scoped Inbox/Live/Runs: approve exact planHashes, pause a session/board/token immediately, or revert an applied run with conflict checks.",
  "features.panel.collab.c2.title": "Personal Inbox, @Mentions & Emails",
  "features.panel.collab.c2.body":
    "Dedicated /inbox & header bell over /users/me/events SSE with All/Mentions/Invitations/Approvals/System tabs, unread undo, code-safe @mentions, and email digests.",
  "features.panel.collab.c3.title": "Typed Comments & Edit Revisions",
  "features.panel.collab.c3.body":
    "Filter discussions by note, status, question, blocker, evidence, or handoff, and inspect character-level before/after diffs across up to 50 immutable comment revisions.",
  "features.panel.collab.c4.title": "Roles, Realtime SSE & Share Links",
  "features.panel.collab.c4.body":
    "Invite ADMIN, MEMBER, or time-limited VIEWER teammates, see live presence outlines, and publish /s/<token> Live or Snapshot read-only links and themeable embeds.",

  "features.panel.platform.title":
    "8-hub Master Console, Read Model v1, and horizontal scaling",
  "features.panel.platform.lead":
    "Engineered for serious self-hosters: separate operator auth, partitioned PostgreSQL logs, conditional compressed reads, and multi-replica Compose overlays.",
  "features.panel.platform.c1.title": "8-Hub Master Admin Console",
  "features.panel.platform.c1.body":
    "Separate /app/admin contour with OWNER/OPERATOR roles, schema-first entity tables, board content & workflow editing with audit correlation, moderation, and observability.",
  "features.panel.platform.c2.title": "Read Model v1 & Partitioned Logs",
  "features.panel.platform.c2.body":
    "Summary + cursor-paged card detail with ETag/304, Brotli/gzip, LRU aggregate cache, and monthly RANGE-partitioned Command & Preimage tables for fast retention drops.",
  "features.panel.platform.c3.title": "Multi-Replica Scale Overlay",
  "features.panel.platform.c3.body":
    "Scale 2–4 API replicas via docker-compose.scale.yml behind nginx or Caddy with Redis-shared throttling, cross-replica SSE fan-out, and pre-serialized frames.",
  "features.panel.platform.c4.title": "PWA, 50-Step Undo & GDPR Privacy",
  "features.panel.platform.c4.body":
    "Deterministic {do, undo} command pairs with per-entity CAS checks, installable offline PWA shell, OAuth + argon2id auth, 50 MB GDPR export, and 7-day erasure.",

  "tours.title": "Rendered product walkthroughs",
  "tours.lead":
    "Switch clips to preview real recordings from the Janosik app in both light and dark themes.",
  "tours.clip.swarm": "Agent swarm",
  "tours.clip.board": "Board & DnD",
  "tours.clip.watch": "Watch feed",
  "tours.clip.cards": "Rich cards",
  "tours.clip.realtime": "Realtime SSE",
  "tours.clip.sharing": "Public shares",
  "tours.clip.selfhost": "Self-hosting",

  "home.swarm.title": "How an agent swarm works the board",
  "home.swarm.lead":
    "Every agent and browser session runs through the same deterministic reducer and PostgreSQL command log — with leases, task contracts, and human approvals built in.",
  "home.swarm.step1.title": "Issue scoped jnk_ keys & policies",
  "home.swarm.step1.body":
    "Create personal API tokens pinned to one board with Observer, Worker, Reviewer, Admin, or Trusted CI presets, rate budgets, and board-level approval policies.",
  "home.swarm.step2.title": "Wait for work & reserve with a lease",
  "home.swarm.step2.body":
    "Agents long-poll /ready?wait= or call janosik_wait_for_work, then claim a card under a 1m–24h expiring lease so crashed workers never block the team.",
  "home.swarm.step3.title": "Preview plans & drive through commands",
  "home.swarm.step3.body":
    "Dry-run up to 100 commands to get a canonical planHash and diff, attach typed comments (evidence, blocker, handoff), and verify Definition of Done before moving to Done.",
  "home.swarm.step4.title": "Approve, monitor live, or revert runs",
  "home.swarm.step4.body":
    "Destructive plans pause with 409 approval_required for human review in /agents. Every applied run can be inspected with preimages and cleanly reverted.",
  "home.swarm.point1":
    "87 MCP tools across stdio & shared Streamable HTTP gateway",
  "home.swarm.point2":
    "Self-expiring claim leases + Acceptance Criteria / DoD gates",
  "home.swarm.point3":
    "409 approval_required queue + instant pause kill switch",
  "home.swarm.point4":
    "Append-only AgentRun history with conflict-checked rollback",
  "home.swarm.code": "API, MCP & Governance snippets",
  "home.swarm.tab.command": "Command API",
  "home.swarm.tab.mcp": "MCP Config",
  "home.swarm.tab.plan": "Plan & Approval",
  "home.swarm.tab.wait": "Wait for Work",

  "home.more.title": "Crafted down to the last keyboard shortcut",
  "home.more.lead":
    "Every detail designed for daily speed, accessibility (14px scale, 44px touch targets), and data safety.",
  "home.more.wysiwyg": "64k WYSIWYG descriptions with clipboard file paste",
  "home.more.checklists": "Checklists, 6 priorities, covers & due badges",
  "home.more.labels": "14 label colors, WIP caps, epics & JC-001 keys",
  "home.more.filter": "Saved views, faceted filters (/) & ⌘K > commands",
  "home.more.hotkeys": "Layout-aware shortcuts (?), j/k/n/c & 50-step undo",
  "home.more.views": "Kanban, Calendar, Table, Watch & Simplify density",
  "home.more.offline": "Installable PWA shell + 9 column accent styles",
  "home.more.apikeys": "87 MCP tools, Streamable HTTP & scoped jnk_ tokens",
  "home.more.claims": "Expiring claim leases & dry-run planHash approvals",
  "home.more.contract": "Acceptance criteria, DoD gates & workflow matrix",
  "home.more.attribution": "Personal Inbox SSE, @mentions & comment revisions",
  "home.more.share": "Live & Snapshot /s/<token> links + themeable embeds",
  "home.more.admin": "8-hub Master Admin console & multi-replica scale",

  "home.oss.title": "Open source. Self-hosted. Built to scale.",
  "home.oss.body":
    "Deploy in one Docker container with PostgreSQL, or scale horizontally to 2–4 API replicas behind nginx or Caddy with Redis. AGPL-3.0 gives you full ownership with zero telemetry.",
  "home.oss.point1":
    "AGPL-3.0 — fork, audit, and self-host with no seat limits",
  "home.oss.point2": "Single container or 2–4 replica Compose scale overlay",
  "home.oss.point3": "Zero telemetry, GDPR export & 7-day self-service erasure",

  "home.how.title": "Running in minutes",
  "home.how.lead":
    "One container and PostgreSQL — or add Redis when scaling out.",
  "home.how.step1.title": "Run the installer or Compose",
  "home.how.step1.body":
    "Pull ghcr.io/vitalytolstik/janosik (amd64/arm64) or run install.sh.",
  "home.how.step2.title": "Configure DB & JWT secret",
  "home.how.step2.body":
    "Set DATABASE_URL and JWT_SECRET; optionally add REDIS_URL or SMTP.",
  "home.how.step3.title": "Create your first board",
  "home.how.step3.body":
    "Start blank or with the example board, epics, and workflow template.",
  "home.how.step4.title": "Invite humans & agents",
  "home.how.step4.body":
    "Add team members, mint jnk_ tokens for MCP, or share read-only links.",

  "home.faq.title": "Frequently asked questions",
  "home.faq.q1": "Is Janosik free?",
  "home.faq.a1":
    "Yes — the self-hosted edition is 100% free and open source under AGPL-3.0, including epics, workflow rules, MCP tools, the 8-hub admin console, and multi-replica scaling with no seat limits.",
  "home.faq.q2": "How does Janosik prevent agents from breaking my board?",
  "home.faq.a2":
    "Tokens can be pinned to one board, made read-only, or assigned Observer/Worker/Reviewer/Admin presets. Destructive operations return 409 approval_required with a canonical planHash for human ADMIN sign-off, you can pause any session/board/token instantly, and applied AgentRuns support conflict-checked rollback.",
  "home.faq.q3": "What stops two AI agents from grabbing the same card?",
  "home.faq.a3":
    "Agents discover unblocked, unassigned work via janosik_list_ready_cards or janosik_wait_for_work and acquire a temporary claim lease (1m–24h). Competing claims are rejected, and if an agent crashes, its lease expires automatically.",
  "home.faq.q4": "How many MCP tools are supported and how do fleets connect?",
  "home.faq.a4":
    "@janosik/mcp 0.6.0 exposes 87 tools across 16 groups (boards, epics, columns, cards, checklists, links, comments, attachments, sessions, approvals, plans, runs, plus opt-in members, shares, and account). Desktop clients use stdio, while fleets can share one janosik-mcp-http Streamable HTTP gateway.",
  "home.faq.q5": "Can I enforce Jira-like column rules and card dependencies?",
  "home.faq.a5":
    "Yes. Board ADMINs can configure column transitions in the Workflow Rail & Matrix editor, restrict edges by role, require assignee/due date/description/completed checklists, and link cards with cycle-checked blocks, relates_to, and duplicates relations.",
  "home.faq.q6": "How do Epics and human card keys (JC-001) work?",
  "home.faq.a6":
    "Every board gets a unique reserved prefix so cards receive immutable keys like JC-001 for search and deep links. Board Epics live in Backlog, aggregate subtask completion across all columns, and support undo, SSE, MCP, and admin tracking.",
  "home.faq.q7": "How do Personal Inbox, @mentions, and share links work?",
  "home.faq.a7":
    "Members receive real-time notifications over /users/me/events SSE in the header bell and /inbox (Mentions, Invitations, Approvals, System) plus optional email digests. External stakeholders can view Live or immutable Snapshot /s/<token> links without an account.",
  "home.faq.q8": "Can Janosik handle large boards and high agent concurrency?",
  "home.faq.a8":
    "Yes. Columns virtualize up to 1,000 cards, Read Model v1 serves summary + paged cards with ETag/304 and Brotli, Command tables are monthly RANGE-partitioned, and docker-compose.scale.yml runs 2–4 API replicas behind nginx or Caddy with Redis.",

  "home.cta.title": "Ready to give your team and agents one shared board?",
  "home.cta.lead":
    "Self-host Janosik on your server in minutes, or explore the docs and OpenAPI 3.1 spec.",

  "home.pricing.title": "Free to self-host, forever",
  "home.pricing.lead":
    "Every feature — epics, workflow gates, 87 MCP tools, agent approvals, and horizontal scaling — is included in the AGPL-3.0 self-hosted edition.",
  "home.pricing.cta": "See pricing & comparison",

  "pricing.title": "Free to run on your own server",
  "pricing.lead":
    "Janosik is open source and free to run on your own server with every feature unlocked. The managed cloud is not available yet.",
  "pricing.note":
    "The license is free. You pay only for your own server and infrastructure.",

  "pricing.badge": "Available now",

  "pricing.compare.title": "Self-hosted vs cloud",
  "pricing.compare.lead":
    "The self-hosted edition includes every feature and is available today. The cloud column describes the planned managed service; it is not available yet.",
  "pricing.compare.aria": "Plan comparison",
  "pricing.compare.feature": "Feature",
  "pricing.compare.yes": "Included",
  "pricing.compare.no": "Not included",

  "pricing.cat.board": "The board",
  "pricing.cat.collab": "Collaboration & agents",
  "pricing.cat.admin": "Admin, security & scale",
  "pricing.cat.support": "Hosting & support",

  "pricing.row.views": "Kanban, calendar, table & watch views",
  "pricing.row.epics": "Board epics, JC-001 card keys & saved views",
  "pricing.row.cards": "Drag & drop, 64k docs, links, covers & bulk actions",
  "pricing.row.workflow": "Column workflow rail, matrix & condition gates",
  "pricing.row.offline":
    "Installable PWA; saving changes requires a connection",
  "pricing.row.filters": "Faceted filters, > command palette & 50-step undo",
  "pricing.row.realtime": "Realtime SSE sync & live presence",
  "pricing.row.inbox": "Personal Inbox SSE, @mentions & typed comment history",
  "pricing.row.agents":
    "87 MCP tools, Streamable HTTP gateway, leases & task specs",
  "pricing.row.governance":
    "Approval queues (planHash), pause kill switch & run revert",
  "pricing.row.members": "Board members",
  "pricing.row.boards": "Boards",
  "pricing.row.storage": "Attachment & video storage",
  "pricing.row.shares": "Live & snapshot read-only share links",
  "pricing.row.admin": "8-hub Master Admin console",
  "pricing.row.roles": "Roles, scoped jnk_ keys & OAuth / argon2id",
  "pricing.row.audit": "Activity history, admin audit & GDPR export/erasure",
  "pricing.row.scale": "Read Model v1, partitioned logs & 2–4 replica scale",
  "pricing.row.hosting": "Who runs it",
  "pricing.row.updates": "Updates & maintenance",
  "pricing.row.support": "Support",

  "pricing.value.unlimited": "Unlimited",
  "pricing.value.yourDisk": "Your disk",
  "pricing.value.managed": "Cloud storage",
  "pricing.value.you": "You",
  "pricing.value.us": "We do",
  "pricing.value.auto": "Automatic",
  "pricing.value.community": "Community",
  "pricing.value.priority": "Priority",

  "pricing.limit.boards": "Boards",
  "pricing.limit.members": "Members",
  "pricing.limit.storage": "Storage",

  "pricing.selfhost.name": "Self-hosted",
  "pricing.selfhost.for": "For teams hosting Janosik on their own servers",
  "pricing.selfhost.period": "forever",
  "pricing.selfhost.cta": "Self-host now",
  "pricing.selfhost.f1":
    "Every feature included (87 MCP tools, Epics, Workflow)",
  "pricing.selfhost.f2":
    "Your PostgreSQL database, your uploads, zero telemetry",
  "pricing.selfhost.f3": "AGPL-3.0 — fork, audit & scale to multiple replicas",

  "pricing.cloud.name": "Cloud",
  "pricing.cloud.for": "Managed hosting",
  "pricing.cloud.price": "Not available yet",
  "pricing.cloud.period": "Contact us about the launch",
  "pricing.cloud.cta": "Email us about the launch",
  "pricing.cloud.f1": "Hosting and updates included",
  "pricing.cloud.f2": "Realtime sync, MCP gateway & presence",
  "pricing.cloud.f3": "Email support",

  "pricing.faq.title": "Pricing questions",
  "pricing.faq.q1": "Is the self-hosted edition really free?",
  "pricing.faq.a1":
    "Yes. It is free and open source under the AGPL-3.0 license, with every feature and no seat limit. You only pay for the infrastructure you run it on.",
  "pricing.faq.q2": "Is the managed cloud available?",
  "pricing.faq.a2":
    "Not yet. Email us if you would like to hear about the managed cloud.",
  "pricing.faq.q3": "Will the cloud be priced per user?",
  "pricing.faq.a3":
    "We have not set the pricing yet. The self-hosted edition will remain free with no per-user fee.",
  "pricing.faq.q4": "Can I export my data or move it to another server?",
  "pricing.faq.a4":
    "Yes. Export single boards or workspaces as JSON and import them into another Janosik instance, or use pg_dump and the uploads volume for full server migrations.",

  "pricing.cta.title": "Run Janosik on your own server",
  "pricing.cta.lead":
    "Host Janosik on your own server today. Email us if you would like to hear about the managed cloud.",
  "pricing.waitlist.subject": "Janosik managed cloud",

  "footer.tagline":
    "A self-hosted Kanban workspace for AI agent swarms and their human teams.",
  "footer.product": "Product",
  "footer.resources": "Resources",
  "footer.legal": "Legal",
  "footer.docs": "Documentation",
  "footer.selfhost": "Self-hosting guide",
  "footer.changelog": "Changelog",
  "footer.security": "Security",
  "footer.license": "License",
  "footer.rights": "Janosik contributors",

  "404.title": "Page not found",
  "404.lead": "That page doesn't exist — or it moved.",
  "404.home": "Back to home",
} as const;

const ru: Record<keyof typeof en, string> = {
  "a11y.skip": "Перейти к содержимому",

  "nav.label": "Основная навигация",
  "nav.demo": "Демо",
  "nav.features": "Возможности",
  "nav.pricing": "Тарифы",
  "nav.docs": "Документация",
  "nav.github": "GitHub",

  "cta.signin": "Войти",
  "cta.signup": "Создать аккаунт",
  "cta.demo": "Открыть живое демо",
  "cta.primary": "Развернуть у себя",
  "cta.secondary": "Открыть на GitHub",

  "theme.toggle": "Переключить тему",
  "lang.switch": "Сменить язык",

  "seo.home.title": "Janosik — self-hosted канбан для команд и роя ИИ-агентов",
  "seo.home.description":
    "Самохостимый канбан для команд и ИИ-агентов: 4 вида доски, эпики, правила переходов, 87 MCP-инструментов, подтверждение планов, Inbox и откат на 50 шагов под AGPL-3.0.",
  "seo.pricing.title": "Тарифы Janosik — бесплатная версия для своего сервера",
  "seo.pricing.description":
    "Janosik можно бесплатно разместить на своём сервере по лицензии AGPL-3.0. Облачная версия пока недоступна.",
  "breadcrumb.home": "Главная",

  "home.hero.badge": "v0.3.0 · MCP 0.6.0 (87 инструментов) · AGPL-3.0",
  "home.hero.title":
    "Self-hosted канбан, где люди и ИИ-агенты работают в одном потоке.",
  "home.hero.lead":
    "Четыре синхронизированных вида, эпики на доске, строгие правила переходов и 87 MCP-инструментов с подтверждением рискованных планов. Один чистый редьюсер управляет и браузерной PWA, и логом команд PostgreSQL.",
  "home.hero.note":
    "Бесплатно и с открытым кодом (AGPL-3.0). Без телеметрии. Данные остаются у вас.",
  "home.hero.stat1.val": "87",
  "home.hero.stat1.lbl": "MCP-инструментов в 16 группах",
  "home.hero.stat2.val": "4",
  "home.hero.stat2.lbl": "Доска, Календарь, Таблица и Watch",
  "home.hero.stat3.val": "50×",
  "home.hero.stat3.lbl": "Детерминированная отмена команд",
  "home.hero.stat4.val": "1 000",
  "home.hero.stat4.lbl": "Карточек в колонке с виртуализацией",

  "demo.eyebrow": "Интерактивное пространство",
  "demo.title": "Попробуйте Janosik прямо в браузере",
  "demo.lead":
    "Переключайтесь между всеми четырьмя видами, открывайте эпики и карточки JC-001, проверяйте правила процесса и WIP-лимиты, запускайте шаги агента, одобряйте планы и ставьте рой на паузу.",
  "demo.hintsLabel": "Что попробовать",
  "demo.hint1": "Перетащите карточку или жмите → для проверки процесса и WIP",
  "demo.hint2": "Нажмите «Шаг агента» для лизинга и 409 approval_required",
  "demo.hint3": "Откройте ⌘K Поиск, Матрицу процесса или ленту Watch",
  "demo.loading": "Загрузка интерактивного пространства Janosik…",

  "home.slot.board": "Доска Janosik: колонки с перетаскиваемыми карточками",
  "home.slot.realtime": "Два человека одновременно правят одну доску",
  "home.slot.cards": "Карточка с чек-листом, метками и вложением",
  "home.slot.sharing": "Доступ к доске по ссылке только для чтения",
  "home.slot.selfhost": "Self-hosting Janosik через Docker Compose",
  "home.slot.swarm": "Рой ИИ-агентов двигает карточки по доске Janosik",
  "home.slot.watch": "Вид наблюдения: живая лента изменений доски",

  "features.eyebrow": "Всё, что есть в Janosik v0.3",
  "features.title": "Создано для инженерных команд и агентских роёв",
  "features.lead":
    "Изучите все возможности PWA, общего редьюсера, NestJS-бэкенда, MCP-сервера и 8-хабовой мастер-панели.",

  "features.tab.board": "Виды, эпики и ключи",
  "features.tab.cards": "Карточки и процесс",
  "features.tab.agents": "MCP и рой агентов",
  "features.tab.collab": "Контроль, Inbox и доступ",
  "features.tab.platform": "Админка, масштаб и защита",

  "features.panel.board.title":
    "Четыре вида доски, эпики в Бэклоге и человеческие ключи",
  "features.panel.board.lead":
    "Переключайтесь между Канбаном, Календарём, Таблицей и Watch без потери фильтров и URL-ссылок. Виртуализация легко держит до 1 000 карточек в колонке.",
  "features.panel.board.c1.title": "Канбан, Календарь, Таблица и Watch",
  "features.panel.board.c1.body":
    "Перетаскивание через @dnd-kit, перенос сроков на сетке Месяц/Неделя, инлайн-редактирование в Таблице и живая лента изменений from → to в режиме Watch.",
  "features.panel.board.c2.title": "Эпики доски и ключи JC-001",
  "features.panel.board.c2.body":
    "Группируйте задачи под эпиками (EP-1) в Бэклоге с общим прогрессом по колонкам и находите любую карточку по неизменному ключу вида JC-001.",
  "features.panel.board.c3.title": "Сохранённые виды, массовые действия и >",
  "features.panel.board.c3.body":
    "Сохраняйте наборы фильтров, массово переносите/назначайте до 100 карточек и нажимайте Ctrl/Cmd+K или > для команд, поиска по комментариям и файлам.",
  "features.panel.board.c4.title": "9 стилей колонок и 5 фонов",
  "features.panel.board.c4.body":
    "Настраивайте акценты колонок (полосы, заливка, свечение, стекло), размытие фона, 5 фонов доски и компактный однострочный вид карточек.",

  "features.panel.cards.title":
    "Насыщенные контракты задач, граф связей и гейты переходов",
  "features.panel.cards.lead":
    "Каждая карточка хранит до 64 КБ Markdown, чек-листы, медиавложения, связи с защитой от циклов и правила колонок.",
  "features.panel.cards.c1.title": "WYSIWYG-описания 64k и видео",
  "features.panel.cards.c1.body":
    "Редактор MDXEditor, вставка файлов из буфера обмена (до 25 МБ), фоновое перекодирование видео в H.264 MP4 и восстановление удалённых вложений.",
  "features.panel.cards.c2.title": "Приоритеты, связи и Task Spec",
  "features.panel.cards.c2.body":
    "6 уровней приоритета, 14 цветов меток, обложки, связи blocks / relates_to / duplicates с проверкой циклов, а также Acceptance Criteria и DoD.",
  "features.panel.cards.c3.title": "Рельсовый процесс и Матрица",
  "features.panel.cards.c3.body":
    "Ограничивайте переходы по ролям (ADMIN/MEMBER) и условиям карточки (исполнитель, срок, описание, чек-листы). Недопустимый перенос вернёт 409 workflow.",
  "features.panel.cards.c4.title": "Архив и Недавно удалённые",
  "features.panel.cards.c4.body":
    "Архивируйте карточки и колонки целиком с проверкой WIP при возврате и восстанавливайте мягко удалённые карточки, колонки, комментарии и файлы.",

  "features.panel.agents.title":
    "87 MCP-инструментов, HTTP-шлюз и самоочищающийся лизинг",
  "features.panel.agents.lead":
    "Подключайте Claude, Cursor, VS Code, opencode или Codex по stdio или через общий Streamable HTTP-шлюз на сотни сессий в одном процессе Node.",
  "features.panel.agents.c1.title": "@janosik/mcp 0.6.0 (16 групп)",
  "features.panel.agents.c1.body":
    "Полное управление досками, эпиками, карточками, чек-листами, связями, комментариями, сессиями, апрувами, планами и запусками, плюс --read-only.",
  "features.panel.agents.c2.title": "Работа без поллинга и лизинг",
  "features.panel.agents.c2.body":
    "Агенты вызывают janosik_list_ready_cards или long-poll janosik_wait_for_work и берут задачу в аренду на 1 мин–24 ч: сбой агента не блокирует карточку навсегда.",
  "features.panel.agents.c3.title": "Dry-run планы и атомарные батчи",
  "features.panel.agents.c3.body":
    "Проверяйте до 100 команд через janosik_plan_changes, получайте diff и канонический planHash, а затем применяйте изменения одной транзакцией.",
  "features.panel.agents.c4.title": "Ключи jnk_ и умные лимиты",
  "features.panel.agents.c4.body":
    "Выдавайте токены со скоупом Observer, Worker, Reviewer, Admin или Trusted CI, привязкой к одной доске, режимом только чтения и очередями запросов.",

  "features.panel.collab.title":
    "Контроль человека, персональный Inbox и публичные ссылки",
  "features.panel.collab.lead":
    "Автономность агентов под полным контролем: одобряйте опасные планы, останавливайте рой в один клик, общайтесь в реальном времени и делитесь ссылками.",
  "features.panel.collab.c1.title": "Agent Control и очередь апрувов",
  "features.panel.collab.c1.body":
    "Единый центр /agents и диалог на доске (Inbox / Live / Runs): подтверждайте planHash, ставьте на паузу сессии/доски/токены или откатывайте запуски.",
  "features.panel.collab.c2.title": "Персональный Inbox, @упоминания и почта",
  "features.panel.collab.c2.body":
    "Вкладки Все / Упоминания / Инвайты / Апрувы / Системные по личному SSE /users/me/events, отмена прочтения, безопасные @упоминания и письма-дайджесты.",
  "features.panel.collab.c3.title": "Типы комментариев и история правок",
  "features.panel.collab.c3.body":
    "Фильтруйте тред по note, status, question, blocker, evidence и handoff и просматривайте до 50 неизменяемых ревизий с посимвольным diff.",
  "features.panel.collab.c4.title": "Роли, SSE-присутствие и /s/<token>",
  "features.panel.collab.c4.body":
    "Приглашайте ADMIN, MEMBER или VIEWER со сроком доступа, наблюдайте за правками в реальном времени и создавайте Live или Snapshot публичные ссылки и iframe.",

  "features.panel.platform.title":
    "Мастер-панель на 8 хабов, Read Model v1 и масштабирование",
  "features.panel.platform.lead":
    "Продумано для надёжного self-hosting: отдельный контур администраторов, партиционированные логи PostgreSQL, сжатие ответов и мульти-реплика Compose.",
  "features.panel.platform.c1.title": "Мастер-панель (8 хабов)",
  "features.panel.platform.c1.body":
    "Изолированный /app/admin с ролями OWNER/OPERATOR, schema-first таблицами, редактором досок и процессов с аудитом, модерацией и метриками.",
  "features.panel.platform.c2.title": "Read Model v1 и партиции лога",
  "features.panel.platform.c2.body":
    "Summary + keyset-страницы карточек с ETag/304, Brotli/gzip, LRU-кешем агрегатов и помесячными RANGE-партициями таблиц Command и Preimage.",
  "features.panel.platform.c3.title": "Горизонтальный масштаб 2–4 реплик",
  "features.panel.platform.c3.body":
    "Запускайте 2–4 API-реплики через docker-compose.scale.yml за nginx или Caddy с общими лимитами в Redis и кросс-реплика SSE fan-out.",
  "features.panel.platform.c4.title": "PWA, откат 50 шагов и GDPR",
  "features.panel.platform.c4.body":
    "Детерминированные пары команд {do, undo} с проверкой версий, устанавливаемая PWA, OAuth + argon2id, экспорт данных (50 МБ) и удаление аккаунта.",

  "tours.title": "Видеообзоры реального интерфейса",
  "tours.lead":
    "Выберите сценарий, чтобы посмотреть записанные ролики из приложения Janosik в светлой и тёмной темах.",
  "tours.clip.swarm": "Рой агентов",
  "tours.clip.board": "Доска и DnD",
  "tours.clip.watch": "Лента Watch",
  "tours.clip.cards": "Карточки",
  "tours.clip.realtime": "Realtime SSE",
  "tours.clip.sharing": "Публичные ссылки",
  "tours.clip.selfhost": "Self-hosting",

  "home.swarm.title": "Как рой агентов работает с доской",
  "home.swarm.lead":
    "И браузер, и каждый ИИ-агент проходят через один и тот же чистый редьюсер и командный лог PostgreSQL — с лизингом, контрактами задач и апрувами.",
  "home.swarm.step1.title": "Выдайте ключи jnk_ и задайте политики",
  "home.swarm.step1.body":
    "Создайте токен для одной доски с ролью Observer, Worker, Reviewer, Admin или Trusted CI, лимитом запросов и правилами одобрения на доске.",
  "home.swarm.step2.title": "Ожидание задач и лизинг карточки",
  "home.swarm.step2.body":
    "Агенты слушают /ready?wait= или janosik_wait_for_work и берут карточку во временную аренду (1 мин–24 ч): зависший агент не заблокирует команду.",
  "home.swarm.step3.title": "Dry-run планы и команды API",
  "home.swarm.step3.body":
    "Проверяйте до 100 команд заранее для получения planHash и diff, оставляйте типизированные комментарии и проверяйте DoD перед закрытием.",
  "home.swarm.step4.title": "Одобряйте, следите и откатывайте",
  "home.swarm.step4.body":
    "Опасные планы останавливаются с 409 approval_required до решения администратора в /agents. Любой применённый запуск можно безопасно откатить.",
  "home.swarm.point1":
    "87 MCP-инструментов по stdio и общему Streamable HTTP-шлюзу",
  "home.swarm.point2":
    "Временный лизинг карточек + Acceptance Criteria и DoD-гейты",
  "home.swarm.point3":
    "Очередь 409 approval_required + мгновенная пауза агентов",
  "home.swarm.point4":
    "Неизменяемый лог AgentRun с проверкой конфликтов при откате",
  "home.swarm.code": "Примеры API, MCP и управления агентами",
  "home.swarm.tab.command": "Command API",
  "home.swarm.tab.mcp": "MCP конфиг",
  "home.swarm.tab.plan": "План и Апрув",
  "home.swarm.tab.wait": "Wait for Work",

  "home.more.title": "Продумано до каждого сочетания клавиш",
  "home.more.lead":
    "Скорость ежедневной работы, доступность (шкала 14px, тач-цели 44px) и сохранность данных.",
  "home.more.wysiwyg": "Описания до 64k со вставкой файлов из буфера обмена",
  "home.more.checklists": "Чек-листы, 6 приоритетов, обложки и сроки",
  "home.more.labels": "14 цветов меток, WIP-лимиты, эпики и ключи JC-001",
  "home.more.filter": "Сохранённые виды, фильтры (/) и команды > в ⌘K",
  "home.more.hotkeys": "Горячие клавиши (?), j/k/n/c и откат на 50 шагов",
  "home.more.views": "Канбан, Календарь, Таблица, Watch и компактный вид",
  "home.more.offline": "Устанавливаемая PWA + 9 стилей акцента колонок",
  "home.more.apikeys": "87 MCP-инструментов, Streamable HTTP и токены jnk_",
  "home.more.claims": "Временный лизинг карточек и апрувы по planHash",
  "home.more.contract": "Критерии приёмки, DoD и матрица переходов",
  "home.more.attribution":
    "Inbox SSE, @упоминания и история правок комментариев",
  "home.more.share": "Live и Snapshot ссылки /s/<token> + встраиваемые виджеты",
  "home.more.admin": "8-хабовая мастер-панель и масштаб на 2–4 реплики",

  "home.oss.title": "Открытый код. Свой сервер. Готово к нагрузке.",
  "home.oss.body":
    "Запустите Janosik в одном контейнере с PostgreSQL или масштабируйте до 2–4 API-реплик за nginx/Caddy с Redis. Лицензия AGPL-3.0 и никакой телеметрии.",
  "home.oss.point1":
    "AGPL-3.0 — форкайте, проверяйте и ставьте без лимита мест",
  "home.oss.point2": "Один контейнер или Compose-оверлей на 2–4 реплики",
  "home.oss.point3": "Без телеметрии, GDPR-экспорт и удаление аккаунта",

  "home.how.title": "Запуск за минуты",
  "home.how.lead":
    "Один контейнер и PostgreSQL — и опциональный Redis при масштабировании.",
  "home.how.step1.title": "Запустите установщик или Compose",
  "home.how.step1.body":
    "Скачайте ghcr.io/vitalytolstik/janosik (amd64/arm64) или install.sh.",
  "home.how.step2.title": "Укажите БД и секрет JWT",
  "home.how.step2.body":
    "Задайте DATABASE_URL и JWT_SECRET; при желании добавьте REDIS_URL и SMTP.",
  "home.how.step3.title": "Создайте первую доску",
  "home.how.step3.body":
    "Начните с пустой доски или готового примера с эпиками и процессом.",
  "home.how.step4.title": "Пригласите людей и агентов",
  "home.how.step4.body":
    "Добавьте команду, выпустите токены jnk_ для MCP или создайте ссылки.",

  "home.faq.title": "Частые вопросы",
  "home.faq.q1": "Janosik бесплатный?",
  "home.faq.a1":
    "Да — версия для собственного сервера полностью бесплатна и открыта по лицензии AGPL-3.0, включая эпики, правила процессов, 87 MCP-инструментов, мастер-панель и горизонтальное масштабирование без ограничений по пользователям.",
  "home.faq.q2": "Как Janosik защищает доску от ошибок ИИ-агентов?",
  "home.faq.a2":
    "Ключи jnk_ ограничиваются одной доской, режимом только чтения и пресетами Observer/Worker/Reviewer/Admin. Опасные действия возвращают 409 approval_required с planHash для одобрения администратором, есть мгновенная пауза сессии/доски/токена и откат запусков.",
  "home.faq.q3": "Что мешает двум агентам взять одну и ту же карточку?",
  "home.faq.a3":
    "Агенты ищут свободные незаблокированные задачи через janosik_list_ready_cards или janosik_wait_for_work и берут временный лизинг (1 мин–24 ч). Конкурентный захват отклоняется, а при сбое агента лизинг истекает сам.",
  "home.faq.q4": "Сколько инструментов в MCP и как подключается рой?",
  "home.faq.a4":
    "@janosik/mcp 0.6.0 включает 87 инструментов в 16 группах. Локальные клиенты подключаются по stdio, а для роя агентов предусмотрен общий Streamable HTTP-шлюз janosik-mcp-http.",
  "home.faq.q5":
    "Можно ли настроить строгие переходы между колонками и зависимости?",
  "home.faq.a5":
    "Да. Администратор доски задаёт разрешённые переходы в редакторе процесса и Матрице, ограничивает роли и проверяет поля карточки (исполнитель, срок, описание, чек-лист). Карточки можно связывать отношениями blocks, relates_to и duplicates с защитой от циклов.",
  "home.faq.q6": "Как работают эпики и ключи карточек (JC-001)?",
  "home.faq.a6":
    "Каждая доска получает уникальный префикс, а карточки — неизменяемые ключи вида JC-001 для поиска и ссылок. Эпики живут в Бэклоге, считают прогресс подзадач по всем колонкам и поддерживаются в undo, SSE, MCP и админке.",
  "home.faq.q7":
    "Как устроены персональный Inbox, @упоминания и публичные ссылки?",
  "home.faq.a7":
    "Участники получают уведомления в реальном времени по личному SSE /users/me/events в колокольчике и на странице /inbox, а внешним зрителям можно выдать Live или неизменяемую Snapshot-ссылку /s/<token> без регистрации.",
  "home.faq.q8": "Выдержит ли Janosik большие доски и нагрузку от роя?",
  "home.faq.a8":
    "Да. Колонки виртуализируют до 1 000 карточек, Read Model v1 отдаёт summary + страницы карточек с ETag/304 и Brotli, лог команд партиционирован по месяцам, а docker-compose.scale.yml запускает 2–4 API-реплики за nginx или Caddy с Redis.",

  "home.cta.title": "Готовы объединить команду и агентов на одной доске?",
  "home.cta.lead":
    "Разверните Janosik на своём сервере за пару минут или изучите документацию и OpenAPI 3.1.",

  "home.pricing.title": "Janosik бесплатный на своём сервере",
  "home.pricing.lead":
    "Все возможности — эпики, правила процесса, 87 MCP-инструментов, апрувы агентов и масштабирование — уже включены в версию AGPL-3.0.",
  "home.pricing.cta": "Смотреть тарифы и сравнение",

  "pricing.title": "Janosik бесплатно на своём сервере",
  "pricing.lead":
    "Janosik можно бесплатно запустить на своём сервере по лицензии AGPL-3.0 со всеми возможностями. Облачная версия пока недоступна.",
  "pricing.note":
    "Лицензия бесплатна. Сервер и инфраструктуру вы оплачиваете самостоятельно.",

  "pricing.badge": "Доступно сейчас",

  "pricing.compare.title": "Свой сервер или облачная версия",
  "pricing.compare.lead":
    "Версия для своего сервера включает все возможности и доступна уже сейчас. В колонке облачной версии описан планируемый сервис — он пока недоступен.",
  "pricing.compare.aria": "Сравнение тарифов",
  "pricing.compare.feature": "Возможность",
  "pricing.compare.yes": "Есть",
  "pricing.compare.no": "Нет",

  "pricing.cat.board": "Доска",
  "pricing.cat.collab": "Совместная работа и агенты",
  "pricing.cat.admin": "Администрирование, защита и масштаб",
  "pricing.cat.support": "Хостинг и поддержка",

  "pricing.row.views": "Канбан, календарь, таблица и режим наблюдения",
  "pricing.row.epics": "Эпики доски, ключи JC-001 и сохранённые виды",
  "pricing.row.cards": "Перетаскивание, описания 64k, связи, обложки и батчи",
  "pricing.row.workflow": "Рельсовый процесс, матрица и условия переходов",
  "pricing.row.offline": "Установка как приложение; для сохранения нужна сеть",
  "pricing.row.filters":
    "Фильтры, палитра > и детерминированный откат 50 шагов",
  "pricing.row.realtime": "Синхронизация SSE и статусы участников онлайн",
  "pricing.row.inbox":
    "Персональный Inbox SSE, @упоминания и история правок комментариев",
  "pricing.row.agents":
    "87 MCP-инструментов, Streamable HTTP-шлюз, лизинг и Task spec",
  "pricing.row.governance":
    "Очередь апрувов (planHash), пауза агентов и откат запусков",
  "pricing.row.members": "Участники доски",
  "pricing.row.boards": "Количество досок",
  "pricing.row.storage": "Хранилище вложений и видео",
  "pricing.row.shares": "Публичные Live и Snapshot ссылки только для чтения",
  "pricing.row.admin": "8-хабовая мастер-панель администратора",
  "pricing.row.roles": "Роли, скоупы ключей jnk_ и OAuth / argon2id",
  "pricing.row.audit": "История действий, аудит и GDPR-экспорт/удаление",
  "pricing.row.scale": "Read Model v1, партиционированные логи и 2–4 реплики",
  "pricing.row.hosting": "Кто размещает приложение",
  "pricing.row.updates": "Обновления и обслуживание",
  "pricing.row.support": "Поддержка",

  "pricing.value.unlimited": "Без ограничений",
  "pricing.value.yourDisk": "На вашем сервере",
  "pricing.value.managed": "Облачное хранилище",
  "pricing.value.you": "Вы",
  "pricing.value.us": "Мы",
  "pricing.value.auto": "Автоматически",
  "pricing.value.community": "Сообщество",
  "pricing.value.priority": "Приоритетная",

  "pricing.limit.boards": "Доски",
  "pricing.limit.members": "Участники",
  "pricing.limit.storage": "Хранилище",

  "pricing.selfhost.name": "На своём сервере",
  "pricing.selfhost.for":
    "Для команд, которые размещают Janosik самостоятельно",
  "pricing.selfhost.period": "навсегда",
  "pricing.selfhost.cta": "Развернуть",
  "pricing.selfhost.f1": "Все возможности включены (87 MCP, Эпики, Процессы)",
  "pricing.selfhost.f2": "Ваша база PostgreSQL, ваши файлы, ноль телеметрии",
  "pricing.selfhost.f3":
    "AGPL-3.0: используйте, проверяйте код и масштабируйте",

  "pricing.cloud.name": "Облако",
  "pricing.cloud.for": "Хостинг и обслуживание приложения",
  "pricing.cloud.price": "Пока недоступно",
  "pricing.cloud.period": "Напишите нам о запуске",
  "pricing.cloud.cta": "Написать нам",
  "pricing.cloud.f1": "Хостинг и обновления включены",
  "pricing.cloud.f2": "Синхронизация, MCP-шлюз и статусы в реальном времени",
  "pricing.cloud.f3": "Поддержка по электронной почте",

  "pricing.faq.title": "Вопросы о тарифах",
  "pricing.faq.q1": "Версия для своего сервера действительно бесплатна?",
  "pricing.faq.a1":
    "Да. Она распространяется по лицензии AGPL-3.0, включает все возможности и не ограничивает число участников. Вы оплачиваете только сервер и другую инфраструктуру, на которой её запускаете.",
  "pricing.faq.q2": "Доступна ли облачная версия?",
  "pricing.faq.a2": "Пока нет. Напишите нам, если вам нужна облачная версия.",
  "pricing.faq.q3":
    "Будет ли оплата облачной версии зависеть от числа участников?",
  "pricing.faq.a3":
    "Цена облачной версии ещё не определена. Версия для своего сервера останется бесплатной и без платы за каждого участника.",
  "pricing.faq.q4":
    "Можно ли экспортировать данные и перенести их на другой сервер?",
  "pricing.faq.a4":
    "Да. Экспортируйте доски в JSON и импортируйте их в другой экземпляр Janosik или переносите всю установку через pg_dump и том загрузок.",

  "pricing.cta.title": "Запустите Janosik на своём сервере",
  "pricing.cta.lead":
    "Разместите Janosik на своём сервере. Если вам нужен облачный вариант, напишите нам.",
  "pricing.waitlist.subject": "Облачная версия Janosik",

  "footer.tagline":
    "Self-hosted канбан-пространство для ИИ-агентов и их команд.",
  "footer.product": "Продукт",
  "footer.resources": "Ресурсы",
  "footer.legal": "Правовая информация",
  "footer.docs": "Документация",
  "footer.selfhost": "Руководство по установке на свой сервер",
  "footer.changelog": "Список изменений",
  "footer.security": "Безопасность",
  "footer.license": "Лицензия",
  "footer.rights": "участники Janosik",

  "404.title": "Страница не найдена",
  "404.lead": "Такой страницы нет — или она переехала.",
  "404.home": "На главную",
};

export const ui = { en, ru } as const;
export type UIKey = keyof typeof en;
