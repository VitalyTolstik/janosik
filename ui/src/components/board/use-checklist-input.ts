import { useState, type ChangeEvent } from "react";
import { useQuotaFeedback } from "@/components/ui/use-quota-feedback";
import { useSlots } from "@/extensions/slots";
import type { useBoardActions } from "@/store/BoardContext";

type AddChecklist = ReturnType<typeof useBoardActions>["addChecklist"];
export type AddEntry = (
  text: string,
  options?: Parameters<AddChecklist>[2],
) => ReturnType<AddChecklist>;

/** Both the card and its quick menu must keep the original input on refusal. */
export function useChecklistInput(add: AddEntry, fallback = "") {
  const { formatQuotaError } = useSlots();
  const quota = useQuotaFeedback();
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);

  const submit = async () => {
    const text = value.trim() || fallback;
    if (!text || pending) return;
    if (!formatQuotaError) {
      void add(text);
      setValue("");
      return;
    }

    quota.clear();
    setPending(true);
    let refused = false;
    try {
      await add(text, {
        onQuota: (details) => {
          refused = quota.report(details);
        },
      });
      if (!refused) setValue("");
    } finally {
      setPending(false);
    }
  };

  return {
    submit,
    alert: quota.alert,
    input: {
      value,
      readOnly: pending,
      "aria-describedby": quota.describedBy,
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        quota.clear();
        setValue(event.target.value);
      },
    },
  };
}
