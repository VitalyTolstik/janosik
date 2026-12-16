import type { ComponentType } from "react";

export type Locale = "en" | "ru";
export type BoardRole = "ADMIN" | "MEMBER" | "VIEWER";
export type MasterRole = "OWNER" | "OPERATOR";

export interface BoardSlotProps {
  boardId: string;
  role: BoardRole;
  locale: Locale;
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

export interface PageSlot<Props extends { role: string }> {
  /** Namespaced URL value. Built-in tabs cannot be replaced. */
  key: `x-${string}`;
  label: Readonly<Record<Locale, string>>;
  /** Visibility only. Every API endpoint must enforce access independently. */
  roles: readonly Props["role"][];
  load: () => Promise<{ default: ComponentType<Props> }>;
}

export interface AppSlots {
  /** Decorative content inside the native button and mobile menu row. */
  boardAction?: ComponentType<BoardSlotProps>;
  boardPanel?: PageSlot<BoardSlotProps>;
  /** Hide both entry points and the panel without remounting the app. */
  boardVisibility?: {
    subscribe(listener: () => void): () => void;
    getSnapshot(): boolean;
  };
  settingsPage?: PageSlot<SettingsPageProps>;
  userPage?: PageSlot<UserPageProps>;
}

export interface MountOptions {
  slots: AppSlots;
  /** Same origin path with leading and trailing slashes, matching Vite base. */
  base: string;
  /** Omit to keep the language handoff and stored preference. */
  locale?: Locale;
}
