/** The tile and Epics list dispatch to the same board actions. */
export type EpicSurfaceAction =
  | "open"
  | "open-new-tab"
  | "copy-link"
  | "edit"
  | "complete"
  | "reopen"
  | "delete"
  | "create";

/** `focus` is the element to restore after a dialog closes. */
export type EpicSurfaceHandler = (
  action: EpicSurfaceAction,
  epicId: string | null,
  focus: HTMLElement | null,
) => void;
