import { useEffect, useRef, useState } from "react";
import { LIMITS, type Label } from "@janosik/shared";

import { useToast } from "@/components/Toast";
import { useQuotaFeedback } from "@/components/ui/use-quota-feedback";
import { useSlots } from "@/extensions/slots";
import { useI18n } from "@/i18n";
import type { CardCreationResult, CardSubmission } from "@/store/BoardContext";

/** The board, table and day composers submit the same ordered label selection. */
export function useComposerLabels<
  Input extends HTMLInputElement | HTMLTextAreaElement = HTMLInputElement,
>(labels?: readonly Label[]) {
  const { t } = useI18n();
  const toast = useToast();
  const { formatQuotaError } = useSlots();
  const feedback = useQuotaFeedback();
  const inputRef = useRef<Input>(null);
  const [selectedLabels, setSelectedLabels] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const inFlight = useRef<Promise<CardCreationResult> | null>(null);
  useEffect(
    () => () => {
      inFlight.current = null;
    },
    [],
  );

  const clearLabels = () => {
    inFlight.current = null;
    feedback.clear();
    setPending(false);
    setSelectedLabels([]);
  };

  const toggleLabel = (labelId: string) => {
    if (selectedLabels.includes(labelId)) {
      setSelectedLabels(selectedLabels.filter((id) => id !== labelId));
    } else if (selectedLabels.length >= LIMITS.labelsPerCard) {
      toast.error(t("limits.maxLabelsOnCard", { limit: LIMITS.labelsPerCard }));
    } else {
      setSelectedLabels([...selectedLabels, labelId]);
    }
  };

  // A board update can remove a selected chip while the user is typing.
  // Keep the draft and require another submit after correcting the selection.
  const submit = (
    send: () => CardSubmission | void,
    resetTitle: () => void,
    onCreated?: (cardId: string) => void,
  ) => {
    if (inFlight.current) return;
    feedback.clear();
    const available = selectedLabels.filter((id) =>
      labels?.some((label) => label.id === id),
    );
    if (available.length !== selectedLabels.length) {
      setSelectedLabels(available);
      toast.error(t("composer.labelUnavailable"));
      return;
    }

    const finish = (result: CardCreationResult | void) => {
      if (result && !result.ok) {
        if (result.quota) feedback.report(result.quota, inputRef.current);
        // Keep the title and all
        // selections except the one the server identified as unavailable.
        if (result.unavailableLabelId !== undefined) {
          setSelectedLabels((ids) =>
            ids.filter((id) => id !== result.unavailableLabelId),
          );
        }
        return;
      }
      clearLabels();
      resetTitle();
      if (result) onCreated?.(result.cardId);
    };
    const result = send();
    if (!(result instanceof Promise)) {
      finish(result);
      return;
    }
    // Hosts that enforce quotas must keep even an unlabelled draft until
    // the server confirms the write. Standalone rapid entry stays immediate.
    if (!formatQuotaError && !selectedLabels.length && !onCreated) {
      finish();
      return;
    }
    inFlight.current = result;
    setPending(true);
    void result.then((outcome) => {
      // The user may have closed this form and started another draft.
      if (inFlight.current !== result) return;
      inFlight.current = null;
      setPending(false);
      finish(outcome);
    });
  };

  return {
    inputRef,
    feedback,
    selectedLabels,
    toggleLabel,
    submit,
    pending,
    clearLabels,
  };
}
