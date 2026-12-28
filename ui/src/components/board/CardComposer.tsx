import { Plus } from "lucide-react";
import { useRef, useState, type FocusEvent, type KeyboardEvent } from "react";

import { useI18n } from "@/i18n";
import { useComposerLabels } from "@/hooks/use-composer-labels";
import type { CardSubmission } from "@/store/BoardContext";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ComposerLabelPicker } from "@/components/board/ComposerLabelPicker";
import { BOARD_ADD_BUTTON } from "@/components/board/board-add-button-styles";
import { LIMITS, type Label } from "@janosik/shared";
import { LimitCounter } from "@/components/ui/limit-counter";
import { cn } from "@/lib/utils";

interface CardComposerProps {
  /** Called with the trimmed title and the labels picked before adding. */
  onSubmit: (
    title: string,
    labelIds?: string[],
    atIndex?: number,
  ) => CardSubmission | void;
  /** Board labels to offer inline — picked before the card is created. */
  labels?: Label[];
  placeholder?: string;
  inputLabel?: string;
  /**
   * Column id exposed as `data-composer-trigger` on the idle button —
   * the `n` shortcut opens the composer by "clicking" this trigger.
   */
  columnId?: string;
  /** Blocks the idle "+ Card" button (e.g. column at its card limit). */
  disabled?: boolean;
  /** Tooltip text shown while blocked. */
  disabledReason?: string;
  /** Insert position passed to onSubmit (inline hover-zone composer). */
  atIndex?: number;
  /** Start in the open (textarea) state — inline zones open in place. */
  defaultComposing?: boolean;
  /** Called whenever the composer returns to the idle state. */
  onClose?: () => void;
}

/**
 * Inline composer for creating a card inside a column.
 * Idle state shows a subtle "+ Card" row; clicking swaps it for a
 * textarea. Enter commits, Shift+Enter inserts a newline, Escape cancels.
 * Below the input, board labels appear as compact toggle chips — tap one
 * to attach it to the card being created (styled like the dialog picker
 * but mini, since this is the quick-add row).
 * After commit the composer stays open for rapid entry of several cards.
 */
export function CardComposer({
  onSubmit,
  labels,
  placeholder,
  inputLabel,
  columnId,
  disabled,
  disabledReason,
  atIndex,
  defaultComposing = false,
  onClose,
}: CardComposerProps) {
  const { t } = useI18n();
  const [composing, setComposing] = useState(defaultComposing);
  const [title, setTitle] = useState("");
  const {
    selectedLabels,
    toggleLabel,
    submit,
    pending,
    keepDraft,
    clearLabels,
    feedback,
    inputRef,
  } = useComposerLabels<HTMLTextAreaElement>(labels);
  // The composer's own region — blur inside it (label chips, buttons) is
  // not a cancel, only focus leaving the whole composer is.
  const rootRef = useRef<HTMLDivElement>(null);

  const reset = () => {
    setTitle("");
    clearLabels();
    setComposing(false);
    onClose?.();
  };

  const commit = () => {
    const trimmed = title.trim();
    if (!trimmed) return;
    submit(
      () =>
        atIndex === undefined
          ? onSubmit(trimmed, selectedLabels)
          : onSubmit(trimmed, selectedLabels, atIndex),
      () => setTitle(""),
    );
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      // The IME owns candidate selection. Do not insert a textarea line break
      // when the browser also delivers the confirming Enter to this handler.
      if (event.key === "Enter") event.preventDefault();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      commit();
    } else if (event.key === "Escape") {
      reset();
    }
  };

  const handleBlur = (event: FocusEvent<HTMLTextAreaElement>) => {
    // Blur fires when focus moves to a label chip or an action button
    // inside the composer — that must NOT close it. Only reset when focus
    // leaves the composer entirely (relatedTarget outside or null).
    if (pending || keepDraft || feedback.alert) return;
    const next = event.relatedTarget;
    if (next && rootRef.current?.contains(next as Node)) return;
    reset();
  };

  const addCardDisabled = Boolean(disabled && disabledReason);

  if (!composing) {
    const button = (
      <button
        type="button"
        disabled={addCardDisabled}
        onClick={() => setComposing(true)}
        aria-label={t("composer.addLabel")}
        {...(columnId ? { "data-composer-trigger": columnId } : {})}
        className={cn(
          BOARD_ADD_BUTTON,
          "group w-full text-muted-foreground hover:bg-hover hover:text-foreground disabled:pointer-events-none",
        )}
      >
        <Plus
          className="transition-transform group-hover:scale-110"
          aria-hidden
        />
        <span aria-hidden="true">{t("composer.addShort")}</span>
      </button>
    );
    return addCardDisabled ? (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="block w-full">{button}</span>
        </TooltipTrigger>
        <TooltipContent>{disabledReason}</TooltipContent>
      </Tooltip>
    ) : (
      button
    );
  }

  return (
    <div ref={rootRef} className="space-y-1.5">
      <Textarea
        ref={inputRef}
        aria-describedby={feedback.describedBy}
        autoFocus
        name="card-composer"
        aria-label={inputLabel}
        value={title}
        readOnly={pending}
        maxLength={LIMITS.cardTitle}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
        placeholder={placeholder ?? t("composer.placeholder")}
        rows={2}
        // Opaque surface: the composer scrolls flush with the card list and
        // a transparent input would let the last card's edge bleed through
        // the top border.
        className="min-h-0 resize-none bg-card"
      />
      <LimitCounter
        length={title.length}
        limit={LIMITS.cardTitle}
        testId="composer-limit"
      />
      {feedback.alert}
      <ComposerLabelPicker
        labels={labels}
        selected={selectedLabels}
        onToggle={toggleLabel}
        disabled={pending}
      />
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          onClick={commit}
          disabled={pending || !title.trim()}
          // Keep focus in the textarea so its onBlur (reset) never fires
          // before the click lands.
          onMouseDown={(event) => event.preventDefault()}
          className="h-7 flex-1 text-ui-body"
        >
          {t("composer.submit")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={reset}
          className="h-7 text-ui-label text-muted-foreground hover:text-foreground"
          onMouseDown={(event) => event.preventDefault()}
        >
          {t("common.cancel")}
        </Button>
      </div>
      <p className="text-ui-meta text-muted-foreground/80">
        {t("composer.hint")}
      </p>
    </div>
  );
}
