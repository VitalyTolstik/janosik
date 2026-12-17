import { readQuotaDetails } from "@janosik/shared";
import { useCallback } from "react";

import { ApiError } from "@/api/client";
import { useI18n } from "@/i18n";

import { useSlots } from "./slots";

/** Use the host copy for typed command refusals and direct API errors. */
export function useQuotaMessage() {
  const { formatQuotaError } = useSlots();
  const { lang } = useI18n();

  return useCallback(
    (errorOrQuota: unknown) => {
      if (!formatQuotaError) return undefined;
      const quota =
        errorOrQuota instanceof ApiError
          ? errorOrQuota.quota
          : readQuotaDetails(errorOrQuota);
      return quota ? formatQuotaError(quota, lang) || undefined : undefined;
    },
    [formatQuotaError, lang],
  );
}
