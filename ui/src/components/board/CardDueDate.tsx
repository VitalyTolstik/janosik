import { useRef, useState } from "react";
import { CalendarClock, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar-lazy";
import {
  TimePickerPanel,
  TimePickerTrigger,
} from "@/components/board/TimePicker";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { formatDateOnly, formatTime, useHour12, useI18n } from "@/i18n";
import { useBoardActions } from "@/store/BoardContext";
import { composeTimestamp, formatTimeOfDay } from "@/utils/time";

/** Time-of-day applied when a date is picked without a time set yet. */
const DEFAULT_TIME = "12:00";

function dueParts(due: number): { date: Date; time: string } {
  const d = new Date(due);
  return {
    date: new Date(d.getFullYear(), d.getMonth(), d.getDate()),
    time: formatTimeOfDay(d),
  };
}

interface DueDatePickerContentProps {
  cardId: string;
  /** Current due date as a Unix timestamp (ms), or absent when unset. */
  dueDate?: number;
  /** Optional callback fired right after the user clears the due date. */
  onRemoved?: () => void;
  /** A scrolling submenu must keep the time wheel inside the calendar footprint. */
  inSubmenu?: boolean;
  autoFocusTime?: boolean;
}

/**
 * The due-date editor body: a calendar, a time field and a remove action.
 * Picking a day or changing the time applies immediately (like the label
 * picker); "remove" clears the field. Shared between the card dialog row
 * (inside CardDueDate) and the table view's inline due editor.
 */
export function DueDatePickerContent({
  cardId,
  dueDate,
  onRemoved,
  inSubmenu = false,
  autoFocusTime,
}: DueDatePickerContentProps) {
  const { setCardDueDate } = useBoardActions();
  const { t, lang } = useI18n();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [timeOpen, setTimeOpen] = useState(false);
  const [time, setTime] = useState(() =>
    typeof dueDate === "number" ? dueParts(dueDate).time : DEFAULT_TIME,
  );
  const due = typeof dueDate === "number" ? dueParts(dueDate) : undefined;

  const applyDate = (date: Date | undefined) => {
    if (!date) return;
    setCardDueDate(cardId, composeTimestamp(date, time));
  };

  const applyTime = (value: string) => {
    setTime(value);
    if (due && value) setCardDueDate(cardId, composeTimestamp(due.date, value));
  };

  const remove = () => {
    setCardDueDate(cardId, undefined);
    onRemoved?.();
  };

  return (
    <>
      <div
        className={
          timeOpen
            ? inSubmenu
              ? "invisible col-start-1 row-start-1"
              : "max-md:hidden"
            : undefined
        }
      >
        <Calendar
          mode="single"
          localeTag={lang}
          selected={due?.date}
          onSelect={applyDate}
        />
      </div>
      <div className="mt-1 flex items-center gap-2 border-t border-border/60 pt-2">
        <TimePickerTrigger
          buttonRef={triggerRef}
          autoFocus={autoFocusTime}
          value={time}
          active={timeOpen}
          onToggle={() => setTimeOpen((o) => !o)}
        />
        {due ? (
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto text-(--chip-red) hover:bg-danger/10 hover:text-(--chip-red)"
            onClick={remove}
            data-testid="due-date-remove"
          >
            <X className="h-3.5 w-3.5" />
            {t("dueDate.remove")}
          </Button>
        ) : null}
      </div>
      {/* In a submenu, share the calendar's grid cell to avoid clipping on
          either side. Standalone popovers use the side wheel on desktop
          and stack it below the trigger on smaller screens. */}
      {timeOpen && (
        <div
          data-testid="due-time-panel"
          className={
            inSubmenu
              ? "col-start-1 row-start-1 self-center p-2"
              : "absolute -bottom-px right-full mr-2 rounded-md border border-border bg-popover p-2 shadow-md animate-in fade-in slide-in-from-right-1 max-lg:static max-lg:right-auto max-lg:bottom-auto max-lg:mt-2 max-lg:mr-0 max-lg:w-full max-lg:max-w-none max-lg:animate-none"
          }
        >
          <TimePickerPanel
            value={time}
            onChange={applyTime}
            autoFocus={inSubmenu}
            onConfirm={() => {
              setTimeOpen(false);
              triggerRef.current?.focus();
            }}
            className={
              inSubmenu ? "[&>*]:flex-1" : "max-lg:w-full max-lg:[&>*]:flex-1"
            }
          />
        </div>
      )}
    </>
  );
}

interface CardDueDateProps {
  cardId: string;
  /** Current due date as a Unix timestamp (ms), or absent when unset. */
  dueDate?: number;
  /** VIEWER mode (TASK-35): static text instead of the date popover. */
  readOnly?: boolean;
}

/**
 * Due-date row in the card dialog: a trigger button with the current
 * deadline (or a "set" placeholder) opening a popover with the shared
 * DueDatePickerContent. Read-only renders the deadline as plain text (and
 * nothing at all when the card has no deadline).
 */
export function CardDueDate({
  cardId,
  dueDate,
  readOnly = false,
}: CardDueDateProps) {
  const { t, lang } = useI18n();
  const hour12 = useHour12();
  const [open, setOpen] = useState(false);
  const due = typeof dueDate === "number" ? dueParts(dueDate) : undefined;

  if (readOnly && !due) return null;

  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-ui-label font-medium text-muted-foreground">
        {t("dueDate.label")}
      </span>
      {readOnly ? (
        <span className="text-ui-body text-foreground">
          {due
            ? `${formatDateOnly(dueDate as number, lang)}, ${formatTime(due.time, lang, hour12)}`
            : t("dueDate.set")}
        </span>
      ) : (
        <Popover open={open} onOpenChange={(next) => setOpen(next)}>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              data-testid="due-date-trigger"
              className="text-ui-label"
            >
              <CalendarClock className="h-3.5 w-3.5" />
              {due
                ? `${formatDateOnly(dueDate as number, lang)}, ${formatTime(due.time, lang, hour12)}`
                : t("dueDate.set")}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="relative w-auto p-3 max-lg:w-[min(20rem,calc(100vw-1rem))] max-lg:max-w-[calc(100vw-1rem)]"
          >
            <DueDatePickerContent
              cardId={cardId}
              dueDate={dueDate}
              onRemoved={() => setOpen(false)}
            />
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
