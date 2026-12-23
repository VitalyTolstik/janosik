import type { ScopePreset, UserTokenDto } from "@janosik/shared";
import type { MessageKey } from "@/i18n";

export type KeyAction =
  | { kind: "create" }
  | { kind: "edit" | "replace" | "revoke"; token: UserTokenDto };

export const scopeLabels: Record<ScopePreset, MessageKey> = {
  observer: "account.tokens.presetObserver",
  worker: "account.tokens.presetWorker",
  reviewer: "account.tokens.presetReviewer",
  admin: "account.tokens.presetAdmin",
};

// The local guard caps even older keys that had a larger or unset budget.
export const MAX_BUDGET = 600;

export function budget(token: UserTokenDto) {
  return Math.min(token.rateLimitPerMinute ?? MAX_BUDGET, MAX_BUDGET);
}

export function live(token: UserTokenDto, now: number) {
  return (
    token.revokedAt === null &&
    (token.expiresAt === null || token.expiresAt > now)
  );
}
