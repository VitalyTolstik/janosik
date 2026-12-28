import { readQuotaDetails } from "@janosik/shared";
import { useCallback } from "react";

import { ApiError } from "@/api/client";
import { useI18n } from "@/i18n";

import { useSlots } from "./slots";

/** Use the host copy for typed command refusals and direct API errors. */
export function useQuotaMessage() {
  const { formatQuotaError } = useSlots();
  const { lang, t } = useI18n();

  return useCallback(
    (errorOrQuota: unknown) => {
      if (
        errorOrQuota instanceof ApiError &&
        errorOrQuota.code === "storage_pressure"
      )
        return t("limits.storagePressure");
      const quota =
        errorOrQuota instanceof ApiError
          ? errorOrQuota.quota
          : readQuotaDetails(errorOrQuota);
      const hostMessage = quota && formatQuotaError?.(quota, lang);
      if (hostMessage) return hostMessage;
      if (
        errorOrQuota instanceof ApiError &&
        errorOrQuota.code === "free_video_disabled"
      )
        return t("card.attachments.videoUnavailable");
      return undefined;
    },
    [formatQuotaError, lang, t],
  );
}
