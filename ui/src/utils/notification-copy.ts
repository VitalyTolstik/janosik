import type { AttentionNotificationDto } from "@janosik/shared";

import type { MessageKey } from "@/i18n";

type Translate = (
  key: MessageKey,
  params?: Record<string, string | number>,
) => string;

export interface NotificationCopy {
  title: string;
  body: string | null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function count(value: unknown): number {
  return Array.isArray(value) ? value.length : 1;
}

const TITLES = {
  "agent.blocked": "notifications.system.agentBlocked.title",
  "agent.needs_human": "notifications.system.agentNeedsHuman.title",
  "approval.cancelled": "notifications.system.approvalCancelled.title",
  "approval.consumed": "notifications.system.approvalConsumed.title",
  "approval.decided": "notifications.system.approvalDecided.title",
  "approval.expired": "notifications.system.approvalExpired.title",
  "approval.requested": "notifications.system.approvalRequested.title",
  "card.assigned": "notifications.system.cardAssigned.title",
  "claim.expired": "notifications.system.claimExpired.title",
  "quota.exceeded": "notifications.system.quotaExceeded.title",
  "token.revoked": "notifications.system.tokenRevoked.title",
} satisfies Record<string, MessageKey>;

const BODIES = {
  "agent.blocked": "notifications.system.agentBlocked.body",
  "agent.needs_human": "notifications.system.agentNeedsHuman.body",
  "approval.cancelled": "notifications.system.approvalCancelled.body",
  "approval.consumed": "notifications.system.approvalConsumed.body",
  "approval.expired": "notifications.system.approvalExpired.body",
  "card.assigned": "notifications.system.cardAssigned.body",
  "claim.expired": "notifications.system.claimExpired.body",
  "token.revoked": "notifications.system.tokenRevoked.body",
} satisfies Record<string, MessageKey>;

const GENERIC_BODIES = {
  "agent.blocked": "notifications.system.agentBlocked.bodyGeneric",
  "agent.needs_human": "notifications.system.agentNeedsHuman.bodyGeneric",
  "card.assigned": "notifications.system.cardAssigned.bodyGeneric",
  "claim.expired": "notifications.system.claimExpired.bodyGeneric",
  "token.revoked": "notifications.system.tokenRevoked.bodyGeneric",
} satisfies Record<string, MessageKey>;

/**
 * System-generated notifications are stored in the recipient's locale at write
 * time. The app language may change later, so the row renders the current
 * template for its type instead of the frozen stored copy. Only known system
 * types are translated; agent-authored mentions keep their stored text.
 */
export function localizedNotificationCopy(
  item: AttentionNotificationDto,
  t: Translate,
): NotificationCopy {
  if (item.type === "comment.mention") {
    const data = item.data ?? {};
    // A rich mention row builds its own localized framing; its excerpt and
    // actor text stay exactly as written.
    if (typeof data.excerpt === "string" && data.excerpt.trim() !== "") {
      return { title: item.title, body: item.body };
    }
    const name = text(data.actorName) ?? text(data.authorName);
    if (name === null) {
      return { title: item.title, body: item.body };
    }
    return {
      title: t("notifications.inbox.mention.title", { name }),
      body: item.body,
    };
  }

  const titleKey = (TITLES as Record<string, MessageKey>)[item.type];
  if (titleKey === undefined) {
    return { title: item.title, body: item.body };
  }

  const data = item.data ?? {};
  switch (item.type) {
    case "approval.requested":
      return {
        title: t(titleKey),
        body: t(
          item.boardArchived
            ? "board.archivedReadOnly"
            : "notifications.system.approvalRequested.body",
        ),
      };
    case "approval.decided": {
      const approved =
        text(data.decision)?.toLowerCase() === "approved" ||
        text(data.decision)?.toLowerCase() === "approve";
      return {
        title: t(titleKey),
        body: t(
          approved
            ? "notifications.system.approvalDecided.bodyApproved"
            : "notifications.system.approvalDecided.bodyRejected",
        ),
      };
    }
    case "quota.exceeded": {
      const plan = text(data.resource) === "plan";
      const limit = number(data.limit);
      const current = number(data.current);
      const body =
        limit !== null && current !== null
          ? t(
              plan
                ? "notifications.system.quotaExceeded.bodyPlan"
                : "notifications.system.quotaExceeded.bodyBoards",
              { limit, current },
            )
          : t("notifications.system.quotaExceeded.body");
      return {
        title: t(
          plan ? "notifications.system.quotaExceeded.titlePlan" : titleKey,
        ),
        body,
      };
    }
    case "card.assigned": {
      const name = text(data.actorName);
      return {
        title: t(titleKey),
        body: t(
          name === null
            ? "notifications.system.cardAssigned.bodyGeneric"
            : "notifications.system.cardAssigned.body",
          { name: name ?? "", count: count(data.cardIds) },
        ),
      };
    }
    case "agent.blocked":
    case "agent.needs_human":
    case "claim.expired":
    case "token.revoked": {
      const name =
        text(data.agentName) ?? text(data.tokenName) ?? text(data.actorName);
      const generic = (GENERIC_BODIES as Record<string, MessageKey>)[item.type];
      const specific = (BODIES as Record<string, MessageKey>)[item.type];
      return {
        title: t(titleKey),
        body: name === null ? t(generic!) : t(specific!, { name }),
      };
    }
    default: {
      const bodyKey = (BODIES as Record<string, MessageKey>)[item.type];
      return {
        title: t(titleKey),
        body: bodyKey === undefined ? item.body : t(bodyKey),
      };
    }
  }
}
