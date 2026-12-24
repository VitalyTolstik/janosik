import {
  commentEditKey,
  sameCommentEdit,
  type CommentEditDraft,
  type DraftField,
  type LocalTransport,
} from "@/utils/transport-readiness";
import type { Invoke } from "./notifications";

export type Goal = "hide" | "minimize" | "quit";
export type NativeEvent =
  | { type: "prepare"; id: string; goal: Goal }
  | { type: "resume" }
  | { type: "failed"; goal: Goal }
  | { type: "paused"; ok: boolean };

export interface DesktopStatus {
  tray: boolean;
  background: boolean;
  notifications: boolean;
  port: number;
  earlierDraftsRetained?: boolean;
}

export type Draft =
  | CommentEditDraft
  | {
      cardId: string;
      field: DraftField;
      text: string;
    };

function draftKey(draft: Draft) {
  return draft.field === "commentEdit"
    ? "commentEdit:" + commentEditKey(draft.cardId, draft.commentId)
    : draft.field + ":" + draft.cardId;
}

// Each save supersedes its predecessor, but an ACK for an older edit must
// never erase typing that arrived while its command was in flight.
export class Recovery {
  private readonly rows = new Map<string, Draft>();
  private readonly cancelledBeforeLoad = new Set<string>();
  private loaded = false;
  private revision = 0;
  private saved = 0;
  private active?: Promise<void>;
  private loading?: Promise<Draft[]>;

  constructor(
    private readonly invoke: Invoke,
    private readonly onFailure: () => void,
  ) {}

  load(): Promise<Draft[]> {
    // A slow disk must not leave the window without its close handler.
    // Never replace an unread file, or newer typing that raced the read.
    this.loading ??= this.invoke<Draft[]>("desktop_drafts", { update: null })
      .then((drafts) => {
        for (const draft of drafts) {
          const key = draftKey(draft);
          if (!this.rows.has(key) && !this.cancelledBeforeLoad.has(key)) {
            this.rows.set(key, draft);
          }
        }
        this.loaded = true;
        this.cancelledBeforeLoad.clear();
        return this.list();
      })
      .catch((error: unknown) => {
        this.loading = undefined;
        throw error;
      });
    return this.loading;
  }

  list() {
    return Array.from(this.rows.values());
  }

  record = (
    cardId: string,
    field: DraftField,
    text: string | null,
    expected?: string,
  ) => {
    const key = field + ":" + cardId;
    const prior = this.rows.get(key)?.text;
    if (
      expected !== undefined &&
      expected !== (field === "title" ? prior?.trim() : prior)
    )
      return;
    if (text === prior) return;
    this.update(key, text === null ? undefined : { cardId, field, text });
  };

  readonly commentEdits = {
    read: async (cardId: string, commentId: string) => {
      await this.load().catch(() => undefined);
      const draft = this.rows.get(
        "commentEdit:" + commentEditKey(cardId, commentId),
      );
      return draft?.field === "commentEdit" ? draft : undefined;
    },
    save: (draft: CommentEditDraft) => {
      const key = draftKey(draft);
      const prior = this.rows.get(key);
      if (prior?.field === "commentEdit" && sameCommentEdit(prior, draft))
        return;
      this.update(key, draft);
    },
    clear: (draft: CommentEditDraft) => {
      const key = draftKey(draft);
      const prior = this.rows.get(key);
      if (prior?.field === "commentEdit" && sameCommentEdit(prior, draft))
        this.update(key);
    },
  };

  private update(key: string, draft?: Draft) {
    if (draft) this.rows.set(key, draft);
    else if (!this.rows.delete(key)) return;
    else if (!this.loaded) this.cancelledBeforeLoad.add(key);
    this.revision++;
    // Keep at most one fsync in flight. Updates that arrive during that
    // write are coalesced, without debouncing the first recovery copy.
    if (!this.active) void this.flush().catch(this.onFailure);
  }

  async flush(allowUnreadCopy = false): Promise<void> {
    if (this.saved !== this.revision) {
      try {
        await this.load();
      } catch (error) {
        // Only after the editor drain confirmed persistence: an old unreadable
        // copy must stay on disk, but it is no longer blocking current edits.
        if (allowUnreadCopy && this.rows.size === 0) return;
        throw error;
      }
    }
    while (this.saved !== this.revision) {
      if (!this.active) {
        const revision = this.revision;
        this.active = this.invoke("desktop_drafts", { update: this.list() })
          .then(() => {
            this.saved = revision;
          })
          .finally(() => {
            this.active = undefined;
          });
      }
      await this.active;
    }
  }
}

function captureSelection() {
  const el = document.activeElement;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const direction = el.selectionDirection;
    return () => {
      if (start === null || end === null || !el.isConnected) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(start, end, direction ?? undefined);
    };
  }
  const selection = document.getSelection();
  const range = selection?.rangeCount
    ? selection.getRangeAt(0).cloneRange()
    : null;
  return () => {
    if (
      !range?.startContainer.isConnected ||
      !(el instanceof HTMLElement) ||
      !el.isContentEditable
    )
      return;
    el.focus({ preventScroll: true });
    selection?.removeAllRanges();
    selection?.addRange(range);
  };
}

/** Block new edits without blurring the textarea or dismissing a dialog. */
function blockInput() {
  const block = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const events = [
    "beforeinput",
    "pointerdown",
    "click",
    "keydown",
    "paste",
    "drop",
  ];
  for (const event of events) window.addEventListener(event, block, true);
  return () => {
    for (const event of events) window.removeEventListener(event, block, true);
  };
}

export function lifecycle(
  local: LocalTransport,
  recovery: Recovery,
  invoke: Invoke,
  failed: (goal: Goal) => void,
  paused: (ok: boolean) => void,
) {
  let release: (() => void) | undefined;
  let restore: (() => void) | undefined;
  let current: { canResume: boolean } | undefined;
  const unsubscribe = local.registerDrafts(
    recovery.record,
    recovery.commentEdits,
  );
  function resume() {
    current = undefined;
    release?.();
    release = undefined;
    local.setHidden(false);
    restore?.();
    restore = undefined;
  }
  return {
    async handle(event: NativeEvent) {
      if (event.type === "paused") return paused(event.ok);
      if (event.type === "failed") {
        resume();
        return failed(event.goal);
      }
      if (event.type === "resume") {
        if (!current || current.canResume) resume();
        return;
      }
      const { id, goal } = event;
      const request = { canResume: false };
      current = request;
      restore ??= captureSelection();
      release ??= blockInput();
      let saved = false;
      try {
        const ready = await local.drain();
        await recovery.flush(ready);
        saved = ready;
      } catch {
        // Keep the window and the in-memory draft alive when storage fails.
      }
      if (request !== current) return;
      if (saved) {
        local.setHidden(true);
        // The native host may hide the WebView before its IPC response
        // reaches JS. Its next Resume can arrive before that response.
        request.canResume = goal !== "quit";
      }
      try {
        await invoke("desktop_action", {
          action: { type: "answer", id, saved },
        });
        if (request === current && goal !== "quit") current = undefined;
      } catch {
        if (request === current) {
          resume();
          failed(goal);
        }
      }
    },
    dispose() {
      unsubscribe();
      resume();
    },
  };
}
