import type { ComponentType, HTMLAttributes, ReactNode } from "react";
import { PageHeader, Panel } from "./ui";

/** Reuse the master console primitives without exposing its session or client. */
export const AdminPageHeader: ComponentType<{
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}> = PageHeader;

export const AdminPanel: ComponentType<
  HTMLAttributes<HTMLElement> & {
    children: ReactNode;
  }
> = Panel;
