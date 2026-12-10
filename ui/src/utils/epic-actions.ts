/** The tile and Epics list dispatch to the same board actions. */
export type EpicCopyAction = "copy-link" | "copy-key" | "copy-named-link";

export type EpicSurfaceAction =
  | "open"
  | "open-new-tab"
  | EpicCopyAction
  | "edit"
  | "complete"
  | "reopen"
  | "delete"
  | "create"
  /** Open the Epics list panel in this tab. */
  | "open-list"
  /** Open the Epics list panel in a separate tab. */
  | "open-list-new-tab";

/** `focus` is the element to restore after a dialog closes. */
export type EpicSurfaceHandler = (
  action: EpicSurfaceAction,
  epicId: string | null,
  focus: HTMLElement | null,
) => void;
