import { useEffect, useRef, type KeyboardEvent, type Ref } from "react";
import { Clock } from "lucide-react";

import { cn } from "@/lib/utils";
import { formatTime, useHour12, useI18n } from "@/i18n";
import { composeTime, pad2 } from "@/utils/time";

/** Visible rows in each column (drives the column height). */
const ROWS_VISIBLE = 7;
const ROW_H_PX = 32;

const HOURS_24 = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 60 }, (_, i) => i);

/**
 * The hour labels shown in the picker's hour column. 24h locales read
 * 0–23; 12-hour locales read 12 AM, 1 AM … 11 PM (the internal value
 * stays 0–23 — 12h is a rendering concern only). The AM/PM suffix is
 * kept separate so it renders as a small inline tag instead of a
 * full-size second word.
 */
function hourOptions(
  hour12: boolean,
): { value: number; label: string; suffix?: string }[] {
  if (!hour12) {
    return HOURS_24.map((h) => ({ value: h, label: pad2(h) }));
  }
  return HOURS_24.map((h) => {
    const suffix = h < 12 ? "AM" : "PM";
    const display = h % 12 === 0 ? 12 : h % 12;
    return { value: h, label: String(display), suffix };
  });
}

function Column({
  options,
  selected,
  onSelect,
  onActivate,
  autoFocus,
  label,
}: {
  options: { value: number; label: string; suffix?: string }[];
  selected: number;
  onSelect: (value: number) => void;
  /** Click / Enter / Space only — arrows must not confirm (TASK-156). */
  onActivate?: (value: number) => void;
  autoFocus?: boolean;
  label: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  // Center the selected value when the panel opens.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const target = list.querySelector<HTMLElement>(
      `[data-value="${selected}"]`,
    );
    if (target) {
      list.scrollTop = target.offsetTop - list.clientHeight / 2 + ROW_H_PX / 2;
    }
  }, [selected]);

  // The modal card dialog locks page scroll (Radix RemoveScroll), which
  // preventDefaults wheel events over this portaled popover — at document
  // level, on the bubble phase, i.e. AFTER any listener on the list itself
  // has run, and the native scroll never fires. So listen on the document
  // bubble phase too: when the default was suppressed for a wheel event
  // over this column, scroll it manually (outside a modal nothing is
  // prevented and the browser scrolls natively).
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const onWheel = (e: WheelEvent) => {
      if (e.defaultPrevented && list.contains(e.target as Node)) {
        list.scrollTop += e.deltaY;
      }
    };
    document.addEventListener("wheel", onWheel, { passive: true });
    return () => document.removeEventListener("wheel", onWheel);
  }, []);

  // Arrow/Home/End navigation (TASK-152, C17): the listbox is one tab stop
  // (roving tabindex on the selected option), arrows move the selection.
  // Enter/Space confirm the focused option (TASK-156 review) — the same
  // options a click offers. `preventDefault` stops the native button
  // activation from firing a second confirming click.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      const value = Number((event.target as HTMLElement).dataset?.value);
      if (Number.isNaN(value)) return;
      event.preventDefault();
      onSelect(value);
      onActivate?.(value);
      return;
    }
    let index = options.findIndex((option) => option.value === selected);
    if (event.key === "ArrowDown") index += 1;
    else if (event.key === "ArrowUp") index -= 1;
    else if (event.key === "Home") index = 0;
    else if (event.key === "End") index = options.length - 1;
    else return;
    event.preventDefault();
    const next = options[(index + options.length) % options.length];
    if (!next) return;
    onSelect(next.value);
    listRef.current
      ?.querySelector<HTMLElement>(`[data-value="${next.value}"]`)
      ?.focus();
  };

  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label={label}
      onKeyDown={onKeyDown}
      className="relative snap-y overflow-y-auto rounded-md border border-border/60 bg-muted/30 p-1"
      style={{ height: ROWS_VISIBLE * ROW_H_PX }}
    >
      {options.map(({ value, label: optionLabel, suffix }) => (
        <button
          key={value}
          type="button"
          role="option"
          aria-selected={value === selected}
          autoFocus={autoFocus && value === selected}
          // Roving tabindex: only the selected option is Tab-reachable.
          tabIndex={value === selected ? 0 : -1}
          data-value={value}
          onClick={() => {
            onSelect(value);
            onActivate?.(value);
          }}
          className={cn(
            "flex h-8 w-full snap-center items-center justify-center gap-1 rounded-sm px-2 text-ui-body tabular-nums whitespace-nowrap transition-colors",
            value === selected
              ? "bg-action-primary font-semibold text-primary-foreground"
              : "text-foreground/80 hover:bg-accent hover:text-accent-foreground",
          )}
        >
          {optionLabel}
          {suffix && (
            <span
              className={cn(
                "text-ui-micro font-medium tracking-wide",
                value === selected
                  ? "text-primary-foreground"
                  : "text-muted-foreground",
              )}
            >
              {suffix}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

interface TimePickerTriggerProps {
  /** Current value as "HH:mm" (24h, internal representation). */
  value: string;
  /** Whether the time panel is currently shown (highlights the trigger). */
  active?: boolean;
  onToggle: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  autoFocus?: boolean;
}

/**
 * The clock button showing the current time; toggles the wheel panel
 * rendered by the owner (next to the calendar, not as a nested popover).
 */
export function TimePickerTrigger({
  value,
  active,
  onToggle,
  buttonRef,
  autoFocus,
}: TimePickerTriggerProps) {
  const { t, lang } = useI18n();
  const hour12 = useHour12();
  return (
    <button
      type="button"
      ref={buttonRef}
      autoFocus={autoFocus}
      data-testid="due-date-time"
      aria-label={t("dueDate.timeLabel")}
      aria-expanded={active}
      onClick={onToggle}
      className={cn(
        "inline-flex h-8 items-center gap-2 rounded-md border border-border/70 bg-muted/50 px-2.5 text-ui-body tabular-nums transition-colors hover:border-primary/40 hover:text-(--tab-text)",
        active && "border-primary/40 text-(--tab-text)",
      )}
    >
      <Clock className="h-3.5 w-3.5 opacity-70" aria-hidden />
      {formatTime(value, lang, hour12)}
    </button>
  );
}

interface TimePickerPanelProps {
  /** Current value as "HH:mm" (24h, internal representation). */
  value: string;
  onChange: (value: string) => void;
  /** Called after a minute is picked — the confirming action. */
  onConfirm?: () => void;
  autoFocus?: boolean;
}

/**
 * Premium time picker panel: two scrollable hour/minute columns. The hour
 * column follows the locale convention (24h for ru, 12h with AM/PM for en)
 * while the internal value stays "HH:mm" 24h. Picking an hour applies at
 * once; picking a minute applies and confirms. All colors on design tokens.
 */
export function TimePickerPanel({
  value,
  onChange,
  onConfirm,
  autoFocus,
  className,
}: TimePickerPanelProps & { className?: string }) {
  const { t } = useI18n();
  const hour12 = useHour12();
  const hour = Number.parseInt(value.split(":")[0], 10) || 0;
  const minute = Number.parseInt(value.split(":")[1], 10) || 0;

  return (
    <div className={cn("flex gap-2", className)}>
      <Column
        options={hourOptions(hour12)}
        autoFocus={autoFocus}
        selected={hour}
        onSelect={(h) => onChange(composeTime(h, minute))}
        label={t("dueDate.hoursLabel")}
      />
      <Column
        options={MINUTES.map((m) => ({ value: m, label: pad2(m) }))}
        selected={minute}
        onSelect={(m) => onChange(composeTime(hour, m))}
        onActivate={() => onConfirm?.()}
        label={t("dueDate.minutesLabel")}
      />
    </div>
  );
}
