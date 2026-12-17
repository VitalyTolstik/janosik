import type { ComponentType, HTMLAttributes, ReactNode } from "react";
import { PageHeader, Panel } from "./ui";

export { NumberStepper } from "../components/ui/number-stepper.js";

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
