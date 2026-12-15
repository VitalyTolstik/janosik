import type { ComponentType } from "react";

export type Locale = "en" | "ru";
export type BoardRole = "ADMIN" | "MEMBER" | "VIEWER";
export type MasterRole = "OWNER" | "OPERATOR";

export interface BoardSlotProps {
  boardId: string;
  role: BoardRole;
  locale: Locale;
}

export interface SettingsPageProps {
  role: MasterRole;
  locale: Locale;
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
