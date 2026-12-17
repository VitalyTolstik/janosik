import type { ComponentType } from "react";

export type Locale = "en" | "ru";
export type BoardRole = "ADMIN" | "MEMBER" | "VIEWER";
export type MasterRole = "OWNER" | "OPERATOR";

export interface BoardExtensionRequest {
  scope: "account" | "board";
  /** One lowercase URL segment under the current panel's extension key. */
  path: string;
  /** Optional filter for the current board only. */
  cardId?: string;
}

export interface BoardSlotProps {
  boardId: string;
  role: BoardRole;
  locale: Locale;
  /** Read with the verified membership and session that opened this panel. */
  request?: (input: BoardExtensionRequest) => Promise<unknown>;
  /** A hint to refetch, without exposing command or activity payloads. */
  subscribeToChanges?: (listener: () => void) => () => void;
}

/** Public UI packages remain independent of the host's internal shared module. */
export interface QuotaErrorDetails {
  readonly version: 1;
  readonly metric: string;
  readonly scope: "account" | "board" | "card" | "checklist" | "comment";
  readonly unit: string;
  readonly dimension?: string;
  readonly used?: number;
  readonly reserved?: number;
  readonly limit?: number;
  readonly remaining?: number;
  readonly requested?: number;
  readonly resetAt?: number;
}

export interface AdminExtensionRequest {
  method: "GET" | "PUT";
  /** One lowercase URL segment under the current page's extension key. */
  path: string;
  /** Optional JSON payload for PUT only. */
  body?: unknown;
}

export interface SettingsPageProps {
  role: MasterRole;
  locale: Locale;
  /** Uses the current master session without exposing its credentials. */
  request: (input: AdminExtensionRequest) => Promise<unknown>;
}

export interface UserPageProps extends SettingsPageProps {
  userId: string;
}

export interface UserListPageProps extends SettingsPageProps {
  /** Omit password to receive a generated password once. */
  createUser: (
    input: { email: string; displayName?: string; password?: string },
    options?: { signal?: AbortSignal },
  ) => Promise<{ user: { email: string }; temporaryPassword: string | null }>;
}

export interface PageSlot<Props extends { role: string }> {
  /** Namespaced URL value. Built-in tabs cannot be replaced. */
  key: `x-${string}`;
  label: Readonly<Record<Locale, string>>;
  /** Visibility only. Every API endpoint must enforce access independently. */
  roles: readonly Props["role"][];
  load: () => Promise<{ default: ComponentType<Props> }>;
}

export interface AppSlots {
  formatQuotaError?: (details: QuotaErrorDetails, locale: Locale) => string;
  /** Optional host copy for the native account registration form. */
  signupSubtitle?: Readonly<Record<Locale, string>>;
  /** Decorative content inside the native button and mobile menu row. */
  boardAction?: ComponentType<BoardSlotProps>;
  boardPanel?: PageSlot<BoardSlotProps>;
  /** Hide both entry points and the panel without remounting the app. */
  boardVisibility?: {
    subscribe(listener: () => void): () => void;
    getSnapshot(): boolean;
  };
  settingsPage?: PageSlot<SettingsPageProps>;
  /** The users index for authorized masters. User details stay in the native routes. */
  userListPage?: PageSlot<UserListPageProps>;
  userPage?: PageSlot<UserPageProps>;
}

export interface MountOptions {
  slots: AppSlots;
  /** Same origin path with leading and trailing slashes, matching Vite base. */
  base: string;
  /** Omit to keep the language handoff and stored preference. */
  locale?: Locale;
}
