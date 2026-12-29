import { X } from "lucide-react";
import {
  lazy,
  Suspense,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { LIMITS, type BoardMemberDto, type Epic } from "@janosik/shared";

import { localTransport } from "@/utils/transport-readiness";
import { CardDescriptionSkeleton } from "@/components/board/CardSectionSkeleton";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar-lazy";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { SelectField, type SelectOption } from "@/components/ui/select-field";
import { formatDateOnly, useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { useComposerLabels } from "@/hooks/use-composer-labels";
import { QuotaRefusalMessage } from "@/extensions/QuotaRefusalMessage";
import type { CardSubmission } from "@/store/BoardContext";

// Same editor as card details, loaded on demand: opening/creating an epic is
// the only path that needs MDXEditor in this dialog, and the board itself
// must not pull the editor chunk into its initial bundle.
const DescriptionEditor = lazy(() =>
  import("@/components/editor/DescriptionEditor").then((module) => ({
    default: module.DescriptionEditor,
  })),
);

export interface EpicFormValues {
  title: string;
  description?: string;
  ownerId?: string;
  startDate?: number;
  dueDate?: number;
  /** Create only: a first card in the Backlog column. */
  firstSubtask?: string;
}

interface EpicFormProps {
  epic?: Epic;
  members: BoardMemberDto[];
  /** Label of the primary button ("Create epic" / "Save changes"). */
  submitLabel: string;
  /** Renders the optional first-subtask field (create only). */
  allowFirstSubtask?: boolean;
  busy?: boolean;
  onSubmit: (values: EpicFormValues) => void | Promise<void>;
  onCancel: () => void;
}

const NO_OWNER = "";

function dayFromTimestamp(value: number | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** Midday keeps a date-only value on the same calendar day in every zone. */
function timestampFromDay(date: Date): number {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    12,
  ).getTime();
}

function EpicDateField({
  label,
  clearLabel,
  value,
  onChange,
  testId,
}: {
  label: string;
  clearLabel: string;
  value: number | undefined;
  onChange: (value: number | undefined) => void;
  testId: string;
}) {
  const { t, lang } = useI18n();
  const [open, setOpen] = useState(false);
  const selected = dayFromTimestamp(value);
  const text = selected ? formatDateOnly(value!, lang) : t("epic.noDate");
  return (
    <div className="min-w-0 space-y-1">
      <span className="block text-ui-label font-medium text-muted-foreground">
        {label}
      </span>
      <div className="flex min-w-0 items-center gap-1">
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid={testId}
              aria-label={`${label}: ${text}`}
              className="flex h-9 min-w-0 flex-1 items-center rounded-md border border-input bg-card px-2 text-left text-ui-body hover:border-ring/50 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none max-[1025px]:h-11"
            >
              <span
                className={cn("truncate", !selected && "text-muted-foreground")}
              >
                {text}
              </span>
            </button>
          </PopoverTrigger>
          <PopoverContent className="w-auto p-2" align="start">
            <Calendar
              mode="single"
              localeTag={lang}
              selected={selected}
              onSelect={(date) => {
                if (!date) return;
                onChange(timestampFromDay(date));
                setOpen(false);
              }}
            />
          </PopoverContent>
        </Popover>
        {selected ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-9 w-9 shrink-0 text-muted-foreground max-[1025px]:h-11 max-[1025px]:w-11"
            aria-label={clearLabel}
            title={clearLabel}
            onClick={() => onChange(undefined)}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The shared create/edit epic form (E4): title, description, owner and the
 * start/due pair, plus an optional first subtask on create. The owner list is
 * the active board roster; a removed owner is cleared on save instead of
 * being written back as a stale id.
 */
export function EpicForm({
  epic,
  members,
  submitLabel,
  allowFirstSubtask = false,
  busy = false,
  onSubmit,
  onCancel,
}: EpicFormProps) {
  const { t } = useI18n();
  const titleId = useId();
  const firstSubtaskId = useId();
  const titleRef = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  const [title, setTitle] = useState(epic?.title ?? "");
  const [description, setDescription] = useState(epic?.description ?? "");
  const [ownerId, setOwnerId] = useState(epic?.ownerId ?? NO_OWNER);
  const [startDate, setStartDate] = useState<number | undefined>(
    epic?.startDate,
  );
  const [dueDate, setDueDate] = useState<number | undefined>(epic?.dueDate);
  const [firstSubtask, setFirstSubtask] = useState("");
  const [error, setError] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (busy) return;
    const active = document.activeElement;
    if (
      restoreFocus.current &&
      (active === document.body ||
        active === titleRef.current?.closest('[role="dialog"]'))
    )
      titleRef.current?.focus({ preventScroll: true });
    restoreFocus.current = false;
  }, [busy]);

  const ownerOptions: SelectOption<string>[] = [
    { value: NO_OWNER, label: t("epic.noOwner") },
    ...members.map((member) => ({
      value: member.userId,
      label: [member.displayName, member.email].filter(Boolean).join(" · "),
    })),
  ];
  // A removed member is not an active owner any more: show the neutral
  // option rather than a name that no longer belongs to the board.
  const activeOwner = members.some((member) => member.userId === ownerId)
    ? ownerId
    : NO_OWNER;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (busy) return;
    const nextTitle = title.trim();
    if (!nextTitle) {
      setError(t("epic.titleRequired"));
      titleRef.current?.focus();
      return;
    }
    setError(null);
    restoreFocus.current = event.currentTarget.contains(document.activeElement);
    void onSubmit({
      title: nextTitle,
      // The editor caps plain text; markdown serialization can still add
      // markers, so the stored value gets the same hard limit as before.
      description:
        description.trim().slice(0, LIMITS.epicDescription) || undefined,
      ownerId: localTransport ? epic?.ownerId : activeOwner || undefined,
      startDate,
      dueDate,
      ...(allowFirstSubtask && firstSubtask.trim()
        ? { firstSubtask: firstSubtask.trim() }
        : {}),
    });
  };

  return (
    <form noValidate onSubmit={submit} className="flex min-w-0 flex-col gap-4">
      <div className="space-y-1">
        <label
          htmlFor={titleId}
          className="block text-ui-label font-medium text-muted-foreground"
        >
          {t("epic.title")}
        </label>
        <Input
          id={titleId}
          ref={titleRef}
          autoFocus
          data-testid="epic-form-title"
          className="max-[1025px]:h-11"
          value={title}
          maxLength={LIMITS.epicTitle}
          onChange={(event) => {
            setTitle(event.target.value);
            if (error) setError(null);
          }}
        />
      </div>

      <div className="space-y-1" data-testid="epic-form-description">
        <div className="flex items-center justify-between gap-2">
          <span className="block text-ui-label font-medium text-muted-foreground">
            {t("epic.description")}
          </span>
          <span className="text-ui-micro tabular-nums">
            {description.length}/{LIMITS.epicDescription}
          </span>
        </div>
        <Suspense fallback={<CardDescriptionSkeleton />}>
          <DescriptionEditor
            key={epic?.id ?? "new-epic"}
            value={description}
            onChange={setDescription}
            placeholder={t("card.descriptionPlaceholder")}
            ariaLabel={t("epic.description")}
            maxLength={LIMITS.epicDescription}
          />
        </Suspense>
      </div>

      <div
        className={
          localTransport ? "min-w-0" : "grid min-w-0 gap-3 sm:grid-cols-2"
        }
      >
        {!localTransport && (
          <div className="min-w-0 space-y-1">
            <span className="block text-ui-label font-medium text-muted-foreground">
              {t("epic.owner")}
            </span>
            <SelectField
              value={activeOwner}
              options={ownerOptions}
              ariaLabel={t("epic.owner")}
              testId="epic-form-owner"
              className="max-[1025px]:h-11"
              onChange={setOwnerId}
            />
          </div>
        )}
        <div className="grid min-w-0 grid-cols-2 gap-2">
          <EpicDateField
            label={t("epic.start")}
            clearLabel={t("epic.clearStart")}
            value={startDate}
            onChange={setStartDate}
            testId="epic-form-start"
          />
          <EpicDateField
            label={t("epic.dueLabel")}
            clearLabel={t("epic.clearDue")}
            value={dueDate}
            onChange={setDueDate}
            testId="epic-form-due"
          />
        </div>
      </div>

      {allowFirstSubtask ? (
        <div className="space-y-1">
          <label
            htmlFor={firstSubtaskId}
            className="block text-ui-label font-medium text-muted-foreground"
          >
            {t("epic.firstSubtask")}
          </label>
          <Input
            id={firstSubtaskId}
            data-testid="epic-form-subtask"
            className="max-[1025px]:h-11"
            value={firstSubtask}
            maxLength={LIMITS.cardTitle}
            placeholder={t("epic.firstSubtaskPlaceholder")}
            onChange={(event) => setFirstSubtask(event.target.value)}
          />
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-ui-label text-(--chip-red)">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          className="max-[1025px]:h-11"
          onClick={onCancel}
          disabled={busy}
        >
          {t("common.cancel")}
        </Button>
        <Button
          type="submit"
          className="max-[1025px]:h-11"
          disabled={busy}
          data-testid="epic-form-submit"
        >
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

/** Small inline form for "+ Add subtask" in the detail modal. */
export function EpicSubtaskForm({
  title,
  initial,
  onSubmit,
  onCancel,
}: {
  title: string;
  initial?: { title: string; message: string };
  onSubmit: (title: string) => CardSubmission | void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [value, setValue] = useState(initial?.title ?? "");
  const [message, setMessage] = useState(initial?.message);
  const { submit, feedback, inputRef, pending } = useComposerLabels();
  return (
    <>
      <form
        noValidate
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!value.trim()) return;
          setMessage(undefined);
          submit(
            () => onSubmit(value.trim()),
            () => setValue(""),
          );
        }}
      >
        <label htmlFor={id} className="sr-only">
          {title}
        </label>
        <Input
          id={id}
          autoFocus
          ref={inputRef}
          readOnly={pending}
          aria-describedby={feedback.describedBy}
          value={value}
          maxLength={LIMITS.cardTitle}
          placeholder={title}
          data-testid="epic-subtask-input"
          className="max-[1025px]:h-11"
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              onCancel();
            }
          }}
        />
        <Button
          type="submit"
          size="sm"
          className="max-[1025px]:h-11"
          disabled={pending || !value.trim()}
        >
          {t("epic.addSubtask")}
        </Button>
      </form>
      {message ? <QuotaRefusalMessage message={message} /> : feedback.alert}
    </>
  );
}
