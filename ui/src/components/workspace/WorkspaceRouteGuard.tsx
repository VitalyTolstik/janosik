import { useEffect } from "react";
import { useBlocker } from "react-router-dom";

import { useWorkspacePanel } from "./workspace-panel";

/** Same-page query updates keep the panel mounted. A different page can unmount its form. */
export function WorkspaceRouteGuard() {
  const { hasLeaveGuard, requestLeave } = useWorkspacePanel();
  const navigation = useBlocker(
    ({ currentLocation, nextLocation }) =>
      currentLocation.pathname !== nextLocation.pathname && hasLeaveGuard(),
  );

  useEffect(() => {
    if (navigation.state !== "blocked") return;
    return requestLeave(navigation.proceed, navigation.reset);
  }, [navigation, requestLeave]);

  return null;
}
