import type { APIRoute } from "astro";

import { site as siteConfig } from "../config";
import { withBase } from "../utils/url";

// `/llms.txt` — a plain-text overview for AI systems (see llmstxt.org). It
// gives agents a short, parseable map of the site without scraping, which is
// what the ai-seo skill asks for. Generated so the origin tracks the config.
export const GET: APIRoute = ({ site }) => {
  const abs = (path: string) => new URL(withBase(path), site).href;

  const body = `# ${siteConfig.name}

> ${siteConfig.description}

Janosik (v0.3.0) is a self-hosted Kanban workspace built for human teams and AI agent swarms. Both the React PWA and the NestJS + PostgreSQL backend share one pure reducer (\`@janosik/shared\`) and an append-only command log with 50-step inverse undo/redo.

## Key Capabilities

- **Four Views & Epics**: Kanban (virtualized up to 1,000 cards/column), Calendar (Month/Week + Unscheduled drag), Table (sortable + inline edit), and Watch (live diff stream). Backlog supports Board Epics (\`EP-1\`) with cross-column subtask progress, plus human card keys (\`JC-001\`).
- **Rich Cards & Workflow Rules**: WYSIWYG Markdown descriptions (64k chars), checklists, 6 priorities, 14 label colors, covers, dependency links (\`blocks\` with cycle detection), H.264 video transcoding, card archive & Recently deleted recovery, and configurable column workflow gates (role + card-field conditions).
- **MCP 0.6.0 & Agent Governance**: 87 MCP tools across 16 groups (\`@janosik/mcp\`, stdio & shared Streamable HTTP gateway \`janosik-mcp-http\`), self-expiring claim leases, Acceptance Criteria & DoD task specs, dry-run plans (\`planHash\`), human approval queues (\`409 approval_required\`), live board/session/token pause kill switches, and conflict-checked run rollbacks.
- **Collaboration & Personal Inbox**: Realtime SSE (\`?since=\` resume) + presence, Personal Inbox (\`/inbox\` + \`/users/me/events\` SSE), \`@mentions\`, 6 typed comment kinds with edit revision history, \`ADMIN\`/\`MEMBER\`/\`VIEWER\` roles with expiry, and public Live/Snapshot read-only share links (\`/s/<token>\`).
- **Admin Console & Scale**: Separate 8-hub Master Admin Console (\`/app/admin\`), Read Model v1 (\`ETag/304\`, gzip/Brotli, aggregate LRU cache), monthly partitioned command log, and \`docker-compose.scale.yml\` for 2–4 API replicas behind nginx/Caddy + Redis. Free to self-host under AGPL-3.0.

## Pages

- [Home](${abs("/")}): Interactive workspace demo, full feature explorer, swarm architecture, and FAQ.
- [Pricing](${abs("/pricing/")}): Free self-hosted edition under AGPL-3.0; managed cloud planned.
- [Documentation](${abs("/docs/")}): Install, configure, MCP tools, API contracts, and self-host runbooks.
- [Machine-readable pricing](${abs("/pricing.md")}): Plans and comparison matrix as Markdown.

## Source

- [GitHub](${siteConfig.githubUrl}): Source code, issues and releases.
- [License](${siteConfig.githubUrl}/blob/main/LICENSE): AGPL-3.0.

## Contact

- ${siteConfig.contactEmail}
`;

  return new Response(body, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
