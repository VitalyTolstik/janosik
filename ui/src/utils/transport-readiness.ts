import type { CommentKind } from "@janosik/shared";

export type DraftField = "title" | "description" | "comment";
type RecordDraft = (
  cardId: string,
  field: DraftField,
  text: string | null,
  expected?: string,
) => void;

export interface CommentEditDraft {
  cardId: string;
  commentId: string;
  field: "commentEdit";
  text: string;
  kind: CommentKind;
}

interface CommentEdits {
  read(
    cardId: string,
    commentId: string,
  ): Promise<CommentEditDraft | undefined>;
  save(draft: CommentEditDraft): void;
  clear(draft: CommentEditDraft): void;
}

export function commentEditKey(cardId: string, commentId: string) {
  return JSON.stringify([cardId, commentId]);
}

/** Owned by one desktop profile. Only the local API lifecycle changes this. */
export class LocalTransport {
  private ready = false;
  private readonly listeners = new Set<() => void>();
  private readonly writes = new Set<Promise<void>>();
  private failures = 0;
  private prepare?: () => Promise<boolean>;
  private record?: RecordDraft;
  private commentEdits?: CommentEdits;
  private readonly earlyEdits = new Map<string, CommentEditDraft>();
  private hidden = false;

  isReady = (): boolean => this.ready;
  streamsReady = (): boolean => this.ready && !this.hidden;

  // Hiding suspends live readers, never the owner's write path.
  setHidden(hidden: boolean): void {
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    for (const listener of this.listeners) listener();
  }

  registerDrain(prepare: () => Promise<boolean>) {
    this.prepare = prepare;
    return () => {
      if (this.prepare === prepare) this.prepare = undefined;
    };
  }

  recordDraft: RecordDraft = (...args) => this.record?.(...args);
  readCommentEdit(cardId: string, commentId: string) {
    if (this.commentEdits) return this.commentEdits.read(cardId, commentId);
    const early = this.earlyEdits.get(commentEditKey(cardId, commentId));
    return early ? Promise.resolve(early) : undefined;
  }
  saveCommentEdit(draft: CommentEditDraft) {
    if (this.commentEdits) this.commentEdits.save(draft);
    else
      this.earlyEdits.set(commentEditKey(draft.cardId, draft.commentId), draft);
  }
  clearCommentEdit(draft: CommentEditDraft) {
    if (this.commentEdits) this.commentEdits.clear(draft);
    else {
      const key = commentEditKey(draft.cardId, draft.commentId);
      const prior = this.earlyEdits.get(key);
      if (prior?.text === draft.text && prior.kind === draft.kind)
        this.earlyEdits.delete(key);
    }
  }
  registerDrafts(record: RecordDraft, commentEdits?: CommentEdits) {
    this.record = record;
    this.commentEdits = commentEdits;
    if (commentEdits) {
      for (const draft of this.earlyEdits.values()) commentEdits.save(draft);
      this.earlyEdits.clear();
    }
    return () => {
      if (this.record === record) {
        this.record = undefined;
        this.commentEdits = undefined;
      }
    };
  }

  /** Comments, attachments and settings bypass the command queue. */
  trackWrite(result: Promise<Response>): Promise<Response> {
    this.trackEditor(result.then((response) => response.ok));
    return result;
  }

  trackEditor(result: Promise<boolean>) {
    const done = result.then(
      (ok) => {
        if (!ok) this.failures++;
      },
      () => {
        this.failures++;
      },
    );
    this.writes.add(done);
    void done.then(() => this.writes.delete(done));
  }

  async drain(): Promise<boolean> {
    const start = this.failures;
    const flush = this.prepare;
    if (!flush || !(await flush())) return false;
    if (this.writes.size) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(this.writes),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 3000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (this.failures !== start || this.writes.size || flush !== this.prepare)
      return false;
    // Saving a quiet card edit schedules the final TOUCH_CARD on acceptance.
    // Pick it up before the WebView can be suspended or destroyed.
    return (await flush()) && this.failures === start && this.writes.size === 0;
  }

  setReady(value: boolean): void {
    if (value === this.ready) return;
    this.ready = value;
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  waitForChange(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        unsubscribe();
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const unsubscribe = this.subscribe(finish);
      signal.addEventListener("abort", finish);
    });
  }
}

// A desktop document belongs to exactly one profile. There is no shared
// readiness state between windows or between the web and desktop entries.
export const localTransport =
  import.meta.env.MODE === "desktop" ? new LocalTransport() : undefined;

/** Network connectivity says nothing about an embedded loopback server. */
export function isTransportReady(local = localTransport): boolean {
  return local ? local.isReady() : globalThis.navigator?.onLine !== false;
}

export function subscribeToTransport(
  listener: () => void,
  local = localTransport,
) {
  if (local) return local.subscribe(listener);
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}
