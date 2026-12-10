import { Check } from "lucide-react";
import * as React from "react";

import { cn } from "@/lib/utils";

interface CheckboxProps extends Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  "onChange" | "checked" | "type"
> {
  checked: boolean | "mixed";
  touchTarget?: boolean;
  onCheckedChange: (checked: boolean) => void;
}

/**
 * The app-wide checkbox: a compact rounded box that fills with primary and
 * shows a check when on. Button-based (role="checkbox" + aria-checked), so
 * it works in dropdown menus and keeps native Space/Enter semantics.
 */
export const Checkbox = React.forwardRef<HTMLButtonElement, CheckboxProps>(
  ({ checked, onCheckedChange, touchTarget, className, ...props }, ref) => (
    <button
      ref={ref}
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={() => onCheckedChange(checked !== true)}
      className={cn(
        "group/checkbox flex shrink-0 items-center justify-center rounded focus-visible:outline-none",
        touchTarget
          ? "size-11 lg:size-7"
          : cn(
              "size-4 border transition-colors focus-visible:ring-2 focus-visible:ring-ring",
              checked
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-transparent hover:border-foreground/40",
            ),
        className,
      )}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn(
          "grid size-4 place-items-center",
          touchTarget &&
            "rounded border transition-colors group-focus-visible/checkbox:ring-2 group-focus-visible/checkbox:ring-ring",
          touchTarget &&
            (checked
              ? "border-primary bg-primary text-primary-foreground"
              : "border-muted-foreground group-hover/checkbox:border-foreground"),
        )}
      >
        {checked === "mixed" ? (
          <span className="h-0.5 w-2 rounded-full bg-current" />
        ) : checked ? (
          <Check className="size-3" strokeWidth={3} />
        ) : null}
      </span>
    </button>
  ),
);

Checkbox.displayName = "Checkbox";
