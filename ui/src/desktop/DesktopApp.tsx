import type { AuthUserDto } from "@janosik/shared";
import { lazy, Suspense, useEffect, useState } from "react";

import { DesktopStart } from "./DesktopStart";
import { bindSession, parseBootstrap } from "./transport";

const DesktopWorkspace = lazy(() => import("./DesktopWorkspace"));

export function DesktopApp() {
  const [attempt, setAttempt] = useState(0);
  const [owner, setOwner] = useState<AuthUserDto | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let disposed = false;
    let disconnect: (() => void) | undefined;
    async function start() {
      const { invoke } = await import("@tauri-apps/api/core");
      if (disposed) return;
      const session = parseBootstrap(await invoke("desktop_bootstrap"));
      if (disposed) return;
      const { api } = await import("@/api/client");
      if (disposed) return;
      const unbind = bindSession(session);
      api.setAccessToken(session.accessToken);
      disconnect = () => {
        unbind();
        api.clearAccessToken();
      };
      const user = await api.me();
      if (!user?.id) throw new Error("Missing local owner");
      if (!disposed) setOwner(user);
    }
    void start().catch(() => {
      if (disposed) return;
      disconnect?.();
      disconnect = undefined;
      setFailed(true);
    });
    return () => {
      disposed = true;
      disconnect?.();
    };
  }, [attempt]);

  if (failed)
    return (
      <DesktopStart
        onRetry={() => {
          setFailed(false);
          setAttempt((value) => value + 1);
        }}
      />
    );
  if (!owner) return <DesktopStart />;
  return (
    <Suspense fallback={<DesktopStart />}>
      <DesktopWorkspace owner={owner} />
    </Suspense>
  );
}
