/** E4 epic surfaces share one action vocabulary across the tile, chip and
 * detail modal. `focus` is the element focus should return to when the
 * resulting dialog/sheet closes (usually the tile menu or the Epics chip). */
export type EpicSurfaceAction =
  "open" | "edit" | "complete" | "reopen" | "delete" | "create";

export type EpicSurfaceHandler = (
  action: EpicSurfaceAction,
  epicId: string | null,
  focus: HTMLElement | null,
) => void;
