import { useCallback, useLayoutEffect, useRef } from "react";
import { useNavigationType } from "react-router-dom";

/** Restore the list's position and row when a run detail closes. */
export function useRunListReturn(active: boolean, selectedId: string | null) {
  const listRef = useRef<HTMLDivElement>(null);
  const previous = useRef(selectedId);
  const explicitReturn = useRef(false);
  const navigationType = useNavigationType();
  const scroll = useRef<Array<{ element: HTMLElement; top: number }>>([]);
  const findRow = useCallback(
    (runId: string) =>
      Array.from(
        listRef.current?.querySelectorAll<HTMLButtonElement>("[data-run-id]") ??
          [],
      ).find((button) => button.dataset.runId === runId),
    [],
  );

  const rememberRunRow = useCallback(
    (runId: string) => {
      const positions = [];
      for (
        let element = findRow(runId)?.parentElement;
        element;
        element = element.parentElement
      ) {
        if (element.scrollTop !== 0)
          positions.push({ element, top: element.scrollTop });
      }
      scroll.current = positions;
    },
    [findRow],
  );

  const markRunReturn = useCallback(() => {
    explicitReturn.current = true;
  }, []);

  useLayoutEffect(() => {
    const closedId = previous.current;
    previous.current = selectedId;
    if (selectedId !== null || closedId === null) return;
    const shouldRestore = explicitReturn.current || navigationType === "POP";
    explicitReturn.current = false;
    if (!active || !shouldRestore) {
      scroll.current = [];
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      for (const { element, top } of scroll.current) {
        if (element.isConnected) element.scrollTop = top;
      }
      scroll.current = [];
      (findRow(closedId) ?? listRef.current)?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, findRow, navigationType, selectedId]);

  return { listRef, rememberRunRow, markRunReturn };
}
