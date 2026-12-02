import { useEffect } from "react";
import { useBlocker } from "react-router-dom";

import { useWorkspacePanel } from "./workspace-panel";
import { workspaceScreenKey } from "./workspace-route";

/** Only navigation that leaves the active screen needs its draft guard. */
export function WorkspaceRouteGuard() {
  const { hasLeaveGuard, requestLeave } = useWorkspacePanel();
  const navigation = useBlocker(
    ({ currentLocation, nextLocation }) =>
      hasLeaveGuard() &&
      (currentLocation.pathname !== nextLocation.pathname ||
        workspaceScreenKey(currentLocation) !==
          workspaceScreenKey(nextLocation)),
  );

  useEffect(() => {
    if (navigation.state !== "blocked") return;
    return requestLeave(navigation.proceed, navigation.reset);
  }, [navigation, requestLeave]);

  return null;
}
