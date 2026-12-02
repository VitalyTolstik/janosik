import { useCallback, useMemo } from "react";
import {
  useLocation,
  useNavigate,
  useSearchParams,
  type NavigateOptions,
} from "react-router-dom";

import { routes } from "@/routes";
import { boardWorkspaceParams, readWorkspaceRoute } from "./workspace-route";
import { useOptionalWorkspacePanel } from "./workspace-panel";

type SearchUpdate =
  URLSearchParams | ((current: URLSearchParams) => URLSearchParams);

/** Board controls keep working when a global screen owns the visible URL. */
export function useBoardSearch(boardId: string | undefined) {
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const isGlobal = Boolean(readWorkspaceRoute(location).global);
  const background = useOptionalWorkspacePanel()?.boardSearch ?? "";
  const boardParams = useMemo(() => {
    if (!isGlobal) return params;
    const boardParams = boardWorkspaceParams(params);
    for (const [key, value] of new URLSearchParams(background)) {
      if (!boardParams.has(key)) boardParams.append(key, value);
    }
    return boardParams;
  }, [background, isGlobal, params]);
  const setBoardParams = useCallback(
    (update: SearchUpdate, options?: NavigateOptions) => {
      const next = typeof update === "function" ? update(boardParams) : update;
      if (!isGlobal) {
        setParams(next, { state: location.state, ...options });
        return;
      }
      const filters = boardWorkspaceParams(next);
      if (next.size !== filters.size && boardId) {
        navigate(
          { pathname: routes.board(boardId), search: next.toString() },
          options,
        );
        return;
      }
      const global = new URLSearchParams(params);
      for (const key of boardWorkspaceParams(global).keys()) global.delete(key);
      for (const [key, value] of filters) global.append(key, value);
      setParams(global, { state: location.state, ...options });
    },
    [
      boardId,
      boardParams,
      isGlobal,
      location.state,
      navigate,
      params,
      setParams,
    ],
  );
  return [boardParams, setBoardParams] as const;
}
