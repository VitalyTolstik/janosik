import { useEffect, useState } from "react";
import { api, isApiEnabled } from "@/api/client";

/** Also works when a restored session opens a board or master page directly. */
export function useDocsBaseUrl(): string | null {
  const [baseUrl, setBaseUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!isApiEnabled()) return;
    let active = true;
    void api.authConfig().then(({ docsBaseUrl }) => {
      if (active) setBaseUrl(docsBaseUrl);
    });
    return () => {
      active = false;
    };
  }, []);
  return baseUrl;
}
