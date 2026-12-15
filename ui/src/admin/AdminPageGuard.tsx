import { useEffect, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";

import { adminApi, withAdminRequestTimeout } from "./admin-client";
import { useAdminAuth } from "./AdminAuthContext";
import { useAdminT } from "./admin-i18n";

/** Recheck the master before rendering a lazy extension, including on deep links.
 * A response for an old route, account or focus check must never reopen it. */
export function AdminPageGuard({ children }: { children: ReactNode }) {
  const { admin } = useAdminAuth();
  const t = useAdminT();
  const [access, setAccess] = useState<
    "checking" | "ready" | "rechecking" | "denied"
  >("checking");
  useEffect(() => {
    let generation = 0;
    const verify = async () => {
      const request = ++generation;
      try {
        const current = await withAdminRequestTimeout((signal) =>
          adminApi.me(signal),
        );
        if (request !== generation) return;
        if (current.id !== admin?.id) {
          setAccess("denied");
        } else if (current.role !== admin.role) {
          setAccess("denied");
          adminApi.onAuthRefreshed?.(current);
        } else {
          setAccess("ready");
        }
      } catch {
        if (request === generation) setAccess("denied");
      }
    };
    void verify();
    const recheck = () => {
      setAccess((previous) => (previous === "ready" ? "rechecking" : previous));
      void verify();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") recheck();
    };
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      generation++;
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [admin]);

  if (access === "checking")
    return <Loader2 className="m-4 h-5 w-5 animate-spin" aria-hidden />;
  if (access === "denied")
    return (
      <p role="status" className="p-4">
        {t("admin.common.forbidden")}
      </p>
    );
  // Keep the draft only for this principal while waiting. React 18 does
  // not forward boolean inert, so apply it to the wrapper explicitly.
  const pending = access === "rechecking";
  return (
    <div
      hidden={pending}
      className={pending ? "hidden" : "contents"}
      ref={(node) => {
        node?.toggleAttribute("inert", pending);
      }}
    >
      {children}
    </div>
  );
}
