import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Archive,
  ArchiveRestore,
  Check,
  ArrowRightLeft,
  Copy,
  CopyPlus,
  MoreHorizontal,
  ExternalLink,
  Plus,
  SquareKanban,
  Trash2,
  X,
} from "lucide-react";

import { ConfirmDialog } from "@/components/board/ConfirmDialog";
import { ArchiveDialog } from "@/components/board/ArchiveDialog";
import { CardDescriptionSkeleton } from "@/components/board/CardSectionSkeleton";
import { CardActivity } from "@/components/board/CardActivity";
import { CardChecklists } from "@/components/board/CardChecklists";
import {
  CardAttachments,
  type RestoreAttachmentOutcome,
} from "@/components/board/CardAttachments";
import { CollapsibleSection } from "@/components/board/CollapsibleSection";
import { CardDueDate } from "@/components/board/CardDueDate";
import { CardPriority } from "@/components/board/CardPriority";
import {
  CardAssignee,
  PersonalAssignment,
} from "@/components/board/CardAssignee";
import { CardTaskSpec } from "@/components/board/CardTaskSpec";
import { CardClaim } from "@/components/board/CardClaim";
import { CardLinks } from "@/components/board/CardLinks";
import { CardEpic } from "@/components/board/CardEpic";
import { CardCoverPicker } from "@/components/board/CardCoverPicker";
import { ArchivedBoardNotice } from "@/components/board/ArchivedBoardNotice";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import type { PanelLeaveDecision } from "@/components/workspace/workspace-panel";
import { LabelPicker } from "@/components/board/LabelPicker";
// MDXEditor + Lexical are ~half of the app bundle but only needed once the
// user opens a card — load them on demand (TASK-19). vi.mock in tests
// intercepts the dynamic import the same way as a static one.
const DescriptionEditor = lazy(() =>
  import("@/components/editor/DescriptionEditor").then((m) => ({
    default: m.DescriptionEditor,
  })),
);
// Keystrokes in the title used to re-render the WYSIWYG editor (TASK-156).
const MemoDescriptionEditor = memo(DescriptionEditor);
import { formatDate, useHour12, useI18n } from "@/i18n";
import { localTransport } from "@/utils/transport-readiness";
import { useToast } from "@/components/Toast";
import { LimitCounter } from "@/components/ui/limit-counter";
import { showRemaining } from "@/utils/limit-format";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { SkeletonRegion } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { api, ApiError, isApiEnabled } from "@/api/client";
import { RecoveryNotice } from "@/components/errors/RecoveryNotice";
import { useAuth } from "@/auth/AuthContext";
import { useSlots } from "@/extensions/slots";
import { useQuotaMessage } from "@/extensions/use-quota-message";
import { QuotaRefusalMessage } from "@/extensions/QuotaRefusalMessage";
import {
  embedMarkdown,
  appendAttachmentMarkdown,
  clearAttachmentPreviews,
  hasAttachmentReference,
} from "@/utils/embedAttachments";
import type { DescriptionEditorHandle } from "@/components/editor/DescriptionEditor";
import { useBoard, useBoardAccess } from "@/store/BoardContext";
import { cardById, hasCardDetail } from "@/store/read-model";
import {
  boardMoveBlockReason,
  moveTargetBlockReason,
  restoreTargetBlockReason,
} from "@/utils/workflow";
import { createId } from "@/utils/id";
import { appShareUrl } from "@/utils/app-path";
import { cardPath } from "@/utils/card-nav";
import { copyText } from "@/utils/clipboard";
import { cn } from "@/lib/utils";
import { canEditCardTaskSpec } from "@/utils/card-permissions";
import type { AttachmentDto, LabelColor } from "@janosik/shared";
import { LIMITS } from "@janosik/shared";
import { isColumnFull } from "@janosik/shared";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

interface CardDialogProps {
  cardId: string | null;
  open: boolean;
  /** VIEWER mode (TASK-35): read-only fields, no mutating actions. */
  readOnly?: boolean;
  /**
   * Search deep link (TASK-177.13): scroll to and highlight the exact
   * comment/attachment. An unknown id is ignored, leaving the card dialog as
   * the fallback.
   */
  focusCommentId?: string;
  focusAttachmentId?: string;
  onOpenCommentHistory?: (commentId: string) => void;
  onOpenAttachment?: (attachment: AttachmentDto) => void;
  returnCommentId?: string;
  /**
   * `panel` renders the same card inside the shared right workspace panel
   * (RP-03). The default keeps the centered dialog for surfaces that are not
   * inside BoardWorkspace (public card view, unit tests).
   */
  surface?: "dialog" | "panel";
  onOpenChange: (open: boolean) => void;
}

/** Idle gap after the last keystroke that stamps the final `updatedAt`. */
const QUIET_TOUCH_DELAY_MS = 800;

/**
 * Idle gap before a title edit is written to the store (TASK-150, C8).
 *
 * Writing on every keystroke replaced the whole board object, which
 * re-rendered the dialog — and with it the MDXEditor — for a change the
 * editor shows nothing of. The draft stays local; this timer is the quiet
 * commit, and blur/close flush it at once.
 */
const TITLE_COMMIT_DELAY_MS = 400;

/**
 * Description drafts held back because someone else changed the card while
 * they were being typed (C3), or the host declined the write. Kept per
 * account, board and card, outside the component,
 * so closing or switching the dialog never overwrites the other writer's
 * newer text and reopening the card can ask again. Scoping by board (not just
 * the card id, TASK-147 follow-up) keeps ids from ever colliding across
 * boards. Cleared when the user decides.
 */
interface HeldDraft {
  value: string;
  refusal?: string;
}
const conflictedDrafts = new Map<string, HeldDraft>();

/** Title drafts withheld by the same rule (TASK-156). */
const heldTitles = new Map<string, HeldDraft>();

/** Keep the module-level draft maps bounded (review follow-up). */
const MAX_HELD_DRAFTS = 50;
function rememberDraft(
  drafts: Map<string, HeldDraft>,
  key: string,
  value: string,
  refusal = drafts.get(key)?.refusal,
): void {
  if (!drafts.has(key) && drafts.size >= MAX_HELD_DRAFTS) {
    const oldest = drafts.keys().next().value;
    if (oldest !== undefined) drafts.delete(oldest);
  }
  drafts.set(key, { value, refusal });
}

/** Four text-xl lines plus the textarea padding/border: past this it scrolls. */
const TITLE_MAX_HEIGHT = 132;

/**
 * Card detail popover: edit the title, pick a label, move the card to another
 * column and delete it (with confirmation). Title changes are saved live.
 */
export function CardDialog(props: CardDialogProps) {
  const { user, status } = useAuth();
  if (status === "boot") return null;
  // Local and signed-in editors cannot reuse one another's in-flight state.
  return <CardEditor key={user ? `user:${user.id}` : "local"} {...props} />;
}

function CardEditor({
  cardId,
  open,
  readOnly = false,
  focusCommentId,
  focusAttachmentId,
  onOpenCommentHistory,
  onOpenAttachment,
  returnCommentId,
  surface = "dialog",
  onOpenChange,
}: CardDialogProps) {
  const inPanel = surface === "panel";
  const {
    board,
    dispatch,
    updateCard,
    updateCardAndWait,
    touchCard,
    archiveCard,
    unarchiveCard,
    toggleCardLabel,
    addLabel,
    renameLabel,
    setLabelColor,
    deleteLabel,
    moveCard,
    deleteCard,
    duplicateCard,
    registerDraftFlush,
    loadCardDetail,
  } = useBoard();
  const { role } = useBoardAccess();
  const { user } = useAuth();
  // The conflict-draft key is board-scoped (TASK-147 follow-up). `board` is
  // optional in the store; an empty id only happens before a board loads,
  // when this dialog is not really open.
  const boardId = board?.id ?? "";
  useEffect(() => {
    if (localTransport && open && cardId) return clearAttachmentPreviews;
  }, [open, cardId]);
  const draftKey = useCallback(
    (target: string) => JSON.stringify([user?.id ?? null, boardId, target]),
    [user?.id, boardId],
  );
  // Declared before the handlers so event callbacks can reference it without
  // a temporal-dead-zone access (TASK-156).
  // A card that was already visible and then left the store was deleted; an
  // id that never resolved is still loading its detail.
  const [seenCardFor, setSeenCardFor] = useState<string | null>(null);
  // `?card=` is user input: a bare lookup would resolve `constructor` or
  // `__proto__` to a prototype member and render it as a loaded card.
  const card = cardById(board?.cards, cardId);
  if (card !== undefined && cardId !== null && seenCardFor !== cardId) {
    setSeenCardFor(cardId);
  }
  const { t, lang } = useI18n();
  const { formatQuotaError } = useSlots();
  const quotaMessage = useQuotaMessage();
  const duplicateRequest = useRef<symbol | null>(null);
  const [duplicatePending, setDuplicatePending] = useState(false);
  const [duplicateFailure, setDuplicateFailure] = useState<{
    cardId: string;
    message: string;
  }>();
  const duplicateErrorId = useId();
  const duplicateAction = useRef<HTMLButtonElement>(null);
  const columnAction = useRef<HTMLButtonElement>(null);
  const focusColumnAfterRestore = useRef(false);
  useLayoutEffect(() => {
    setDuplicatePending(false);
    setDuplicateFailure(undefined);
    return () => {
      duplicateRequest.current = null;
    };
  }, [cardId, open]);
  const closeNewEpicRef = useRef<(() => void) | null>(null);
  const onNewEpicOpenChange = useCallback((close: (() => void) | null) => {
    closeNewEpicRef.current = close;
  }, []);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  // The id whose detail read proved the card is gone. The same screen keeps
  // showing the loading surface until then, so an unhydrated direct link is
  // never reported as deleted.
  const [missingDetailFor, setMissingDetailFor] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<{
    cardId: string;
    missing?: boolean;
  }>();
  const detailErrorFor = detailError?.cardId;
  const [detailRetryTick, setDetailRetryTick] = useState(0);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [labelPickerOpen, setLabelPickerOpen] = useState(false);
  const [linkEditorCardId, setLinkEditorCardId] = useState<string | null>(null);
  const [previousLinkCardId, setPreviousLinkCardId] = useState(cardId);
  if (previousLinkCardId !== cardId) {
    setPreviousLinkCardId(cardId);
    setLinkEditorCardId(null);
    setLabelPickerOpen(false);
    // The pending delete belongs to the previous card. Without this reset a
    // card switch (Back/Forward, a link row) would reopen the confirmation
    // for the new card and its Delete button would remove the wrong one.
    setDeleteConfirm(false);
  }
  const contentRef = useRef<HTMLDivElement>(null);
  // TASK-177.9 review: an attachment restore awaits the server. The dialog
  // can switch cards in that window, so the callback compares the card it was
  // created for against this live ref before touching the description draft.
  const liveCardIdRef = useRef(cardId);
  useLayoutEffect(() => {
    liveCardIdRef.current = cardId;
    return () => {
      liveCardIdRef.current = null;
    };
  }, [cardId]);
  // TASK-177.4 UX fix: Radix listens on document capture, so the inline task
  // spec editor must announce itself before Escape reaches the dialog. A ref
  // is enough here: the guard is read from the event handler, never rendered.
  const taskSpecEditingRef = useRef(false);
  const [taskSpecDirty, setTaskSpecDirty] = useState(false);
  const [taskSpecLeave, setTaskSpecLeave] = useState<PanelLeaveDecision | null>(
    null,
  );
  useEffect(() => {
    if (!taskSpecDirty || !open) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [open, taskSpecDirty]);
  const handleTaskSpecEditing = useCallback((editing: boolean) => {
    taskSpecEditingRef.current = editing;
  }, []);
  const focusTaskSpecControl = useCallback(() => {
    const content = contentRef.current;
    const target =
      content?.querySelector<HTMLButtonElement>(
        '[data-testid="card-task-spec-edit"]',
      ) ??
      content?.querySelector<HTMLButtonElement>(
        '[data-testid="card-task-spec"]',
      );
    target?.focus();
  }, []);
  // The element focused when this card opened (the board card face/handle or
  // a table/calendar row). Captured in a layout effect so it runs before
  // Radix's passive auto-focus moves focus into the dialog (U-04).
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const pendingFocusReturnRef = useRef(false);
  useLayoutEffect(() => {
    // The workspace panel and the route trail restore focus to the card that
    // opened the screen; a second restore here would fight the panel.
    if (inPanel) return;
    if (open && !wasOpenRef.current) {
      const active = document.activeElement;
      openerRef.current =
        active instanceof HTMLElement && active !== document.body
          ? active
          : null;
      pendingFocusReturnRef.current = true;
    }
    wasOpenRef.current = open;
  }, [inPanel, open]);
  // Close-path focus return. Radix restores focus from the content's unmount
  // hook, but the board clears `cardId` in the same update, so the dialog is
  // replaced by its "nothing to show" branch before that hook can run. One
  // post-commit timeout (after Radix's own restore attempt) puts the keyboard
  // position back on the card, or on the board landmark when the card is
  // gone (deleted/archived while the dialog was open).
  useEffect(() => {
    if (inPanel || open || !pendingFocusReturnRef.current) return;
    pendingFocusReturnRef.current = false;
    const opener = openerRef.current;
    const timer = window.setTimeout(() => {
      const target =
        opener?.isConnected === true
          ? opener
          : document.querySelector<HTMLElement>('[data-testid="board-main"]');
      target?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [inPanel, open]);
  const hour12 = useHour12();
  const toast = useToast();
  // Fires the "too long" toast once per crossing (not on every keystroke
  // past the limit) and remounts the editor with the clamped markdown —
  // otherwise the editor DOM keeps the oversized text the store rejected.
  const [overflowTick, setOverflowTick] = useState(0);
  const overLimitRef = useRef(false);
  // Quiet updatedAt (TASK-18): live edits dispatch with quiet:true and the
  // debounced touch commits one timestamp per editing session, so sorting
  // by "updated" doesn't reshuffle mid-typing and exports stay clean.
  const touchTimerRef = useRef<number | null>(null);
  // The card the pending timer belongs to, captured when the timer is
  // scheduled — a timer must never stamp a card the user has since opened.
  const touchTargetRef = useRef<string | null>(null);
  const touchCardRef = useRef(touchCard);
  // Mirror the latest action into a ref outside of render (the timer
  // callback must see it without re-creating the timeout).
  useEffect(() => {
    touchCardRef.current = touchCard;
  }, [touchCard]);
  const scheduleTouch = (targetCardId: string) => {
    if (touchTimerRef.current !== null)
      window.clearTimeout(touchTimerRef.current);
    touchTargetRef.current = targetCardId;
    touchTimerRef.current = window.setTimeout(() => {
      touchTimerRef.current = null;
      const target = touchTargetRef.current;
      touchTargetRef.current = null;
      if (target) touchCardRef.current(target);
    }, QUIET_TOUCH_DELAY_MS);
  };
  const flushTouch = useCallback(() => {
    if (touchTimerRef.current !== null) {
      window.clearTimeout(touchTimerRef.current);
      touchTimerRef.current = null;
    }
    const target = touchTargetRef.current;
    touchTargetRef.current = null;
    if (target) touchCardRef.current(target);
  }, []);
  // Stamp the card that was actually edited, even on a native hide.
  useEffect(() => () => flushTouch(), [cardId, open, flushTouch]);
  useEffect(() => {
    if (localTransport) return registerDraftFlush(flushTouch);
  }, [registerDraftFlush, flushTouch]);

  // The description stages keystrokes in the editor and commits once —
  // on blur, card switch or dialog close (owner request: the history must
  // show one "Description changed" per editing session, not one per pause).
  const descriptionDraftRef = useRef<{ cardId: string; value: string } | null>(
    null,
  );

  // U-6: the editor is uncontrolled — it reads the description once, on
  // mount. `seen` is the text it is showing (the mount value, or what this
  // dialog committed itself); when the store's description moves away from
  // it, the change came from elsewhere (another member, an agent, an undo).
  // Untouched editor: it silently reloads. With unsaved typing: a notice
  // asks whether to reload or keep mine, and blur no longer overwrites the
  // other change behind the user's back.
  const liveDescription = board?.cards[cardId ?? ""]?.description ?? "";
  const descriptionKey = open && cardId ? draftKey(cardId) : "";
  const activeKey = useRef(descriptionKey);
  useLayoutEffect(() => {
    activeKey.current = descriptionKey;
    return () => {
      activeKey.current = "";
    };
  }, [descriptionKey]);
  const [descriptionSync, setDescriptionSync] = useState({
    // A remount for an already open card must restore that author's draft.
    key: "",
    seen: liveDescription,
    dirty: false,
    conflict: false,
    epoch: 0,
  });
  // Draft restored from `conflictedDrafts` when this card is reopened with
  // an unresolved conflict; the editor shows it instead of the stored text
  // so «Keep mine» still commits what the user typed.
  const [heldDraft, setHeldDraft] = useState<string | null>(null);
  const [descriptionQuota, setDescriptionQuota] = useState<string>();
  const [pasteQuota, setPasteQuota] = useState<string>();
  if (descriptionSync.key !== descriptionKey) {
    setPasteQuota(undefined);
    // Another card (or the dialog reopened): start from what is stored —
    // unless an unresolved conflict draft was kept for this card (C3), in
    // which case ask again with the user's text restored.
    const restored = descriptionKey
      ? conflictedDrafts.get(descriptionKey)
      : undefined;
    const held = restored?.value;
    const heldConflicts = held !== undefined && held !== liveDescription;
    setDescriptionQuota(heldConflicts ? restored?.refusal : undefined);
    if (held !== undefined && !heldConflicts) {
      conflictedDrafts.delete(descriptionKey);
    }
    setHeldDraft(heldConflicts && held !== undefined ? held : null);
    setDescriptionSync({
      key: descriptionKey,
      seen: heldConflicts && held !== undefined ? held : liveDescription,
      dirty: heldConflicts,
      conflict: heldConflicts,
      epoch: descriptionSync.epoch + 1,
    });
  } else if (
    descriptionSync.seen !== liveDescription &&
    !descriptionSync.conflict
  ) {
    setDescriptionSync(
      descriptionSync.dirty
        ? { ...descriptionSync, conflict: true }
        : {
            ...descriptionSync,
            seen: liveDescription,
            epoch: descriptionSync.epoch + 1,
          },
    );
  }

  // The sync queue can combine title and description in one command.
  // Track each field separately, and stamp the card only after acceptance.
  const pendingWrites = useRef(new Map<string, symbol>());
  const saveField = useCallback(
    (
      target: string,
      patch: { title: string } | { description: string },
      retain: (
        key: string,
        active: boolean,
        message: string | undefined,
      ) => void,
    ) => {
      const keepRejectedTitle = "title" in patch && isApiEnabled();
      if (!formatQuotaError && !localTransport && !keepRejectedTitle) {
        updateCard(target, patch, { quiet: true });
        if ("title" in patch) {
          // The title idle gap already debounced this edit.
          if (touchTimerRef.current !== null) {
            window.clearTimeout(touchTimerRef.current);
            touchTimerRef.current = null;
          }
          touchTargetRef.current = null;
          touchCardRef.current(target);
        } else {
          scheduleTouch(target);
        }
        return;
      }

      const key = draftKey(target);
      const field = ("title" in patch ? "title:" : "description:") + key;
      const request = Symbol();
      pendingWrites.current.set(field, request);
      let quotaReported = false;
      const updating = updateCardAndWait(target, patch, {
        quiet: true,
        silentFailure: false,
        onQuota: (details) => {
          if (pendingWrites.current.get(field) !== request) return;
          quotaReported = true;
          retain(key, activeKey.current === key, quotaMessage(details));
        },
      });
      localTransport?.trackEditor(updating);
      void updating.then((accepted) => {
        if (pendingWrites.current.get(field) !== request) return;
        pendingWrites.current.delete(field);
        const active = activeKey.current === key;
        if (accepted && localTransport) {
          if ("title" in patch)
            localTransport.recordDraft(target, "title", null, patch.title);
          else
            localTransport.recordDraft(
              target,
              "description",
              null,
              patch.description,
            );
        }
        if (
          !accepted &&
          !quotaReported &&
          (localTransport || keepRejectedTitle)
        ) {
          retain(
            key,
            active,
            localTransport
              ? t("recovery.uncertainTitle")
              : t("card.titleRejected"),
          );
        } else if (accepted && active) {
          scheduleTouch(target);
        } else if (localTransport && accepted) {
          // A close or board switch can precede the local commit.
          void dispatch({
            type: "TOUCH_CARD",
            boardId,
            cardId: target,
            at: Date.now(),
          });
        }
      });
    },
    [
      updateCard,
      updateCardAndWait,
      draftKey,
      quotaMessage,
      formatQuotaError,
      boardId,
      dispatch,
      t,
    ],
  );

  const flushStagedDescription = useCallback(
    (force = false) => {
      const staged = descriptionDraftRef.current;
      if (!staged) return;
      if (!force && conflictedDrafts.has(draftKey(staged.cardId))) {
        // Unresolved conflict: never overwrite the other writer's newer text
        // on blur, close, card switch or pagehide (C3). Keep the draft with
        // the card so reopening it can ask again.
        rememberDraft(conflictedDrafts, draftKey(staged.cardId), staged.value);
        descriptionDraftRef.current = null;
        return;
      }
      conflictedDrafts.delete(draftKey(staged.cardId));
      descriptionDraftRef.current = null;
      setHeldDraft(null);
      setDescriptionQuota(undefined);
      // Committed by this dialog: the store's new text is not a foreign one.
      setDescriptionSync((prev) => ({
        ...prev,
        seen: staged.value,
        dirty: false,
        conflict: false,
      }));
      saveField(
        staged.cardId,
        { description: staged.value },
        (key, active, message) => {
          // Hold the submitted draft (or more recent typing) behind the
          // same explicit choice as a concurrent edit. Blur and pagehide
          // must never resend a refused write.
          const newer = descriptionDraftRef.current;
          const value =
            active && newer?.cardId === staged.cardId
              ? newer.value
              : staged.value;
          rememberDraft(conflictedDrafts, key, value, message);
          if (!active) return;
          setDescriptionQuota(message);
          setHeldDraft(value);
          setDescriptionSync((prev) =>
            prev.key === key
              ? {
                  ...prev,
                  seen: value,
                  dirty: true,
                  conflict: true,
                }
              : prev,
          );
        },
      );
    },
    [saveField, draftKey, setHeldDraft, setDescriptionSync],
  );
  const flushDescriptionRef = useRef(flushStagedDescription);
  useEffect(() => {
    flushDescriptionRef.current = flushStagedDescription;
  }, [flushStagedDescription]);
  // A conflict detected while typing is sealed into the per-card store, so a
  // close/switch (which unmounts the editor) cannot drop it (C3).
  useEffect(() => {
    if (!descriptionSync.conflict) return;
    const staged = descriptionDraftRef.current;
    if (staged !== null) {
      rememberDraft(conflictedDrafts, draftKey(staged.cardId), staged.value);
    }
  }, [
    descriptionSync.conflict,
    descriptionSync.epoch,
    descriptionSync.dirty,
    draftKey,
  ]);
  // U-3: the provider flushes the draft before the tab hides or unloads and
  // before logout — typing that never blurred must not be lost.
  useEffect(
    () => registerDraftFlush(() => flushDescriptionRef.current()),
    [registerDraftFlush],
  );
  /** Conflict notice: drop my draft and show the stored description. */
  const reloadDescription = () => {
    descriptionDraftRef.current = null;
    if (cardId) localTransport?.recordDraft(cardId, "description", null);
    setDescriptionQuota(undefined);
    if (cardId) conflictedDrafts.delete(draftKey(cardId));
    setHeldDraft(null);
    setDescriptionSync((prev) => ({
      ...prev,
      seen: liveDescription,
      dirty: false,
      conflict: false,
      epoch: prev.epoch + 1,
    }));
  };
  /** Conflict notice: my draft wins — commit it now, knowingly. */
  const keepMyDescription = () => {
    if (descriptionDraftRef.current === null && cardId) {
      // A pagehide flush may have moved a newer edit into the per-card store.
      const value = conflictedDrafts.get(descriptionKey)?.value ?? heldDraft;
      if (value !== null) descriptionDraftRef.current = { cardId, value };
    }
    if (descriptionDraftRef.current === null) {
      setDescriptionSync((prev) => ({
        ...prev,
        seen: liveDescription,
        conflict: false,
      }));
      return;
    }
    flushStagedDescription(true);
  };
  // Paste-embed (Jira-style): every pasted file uploads as a real card
  // attachment AND embeds into the description at the cursor — an image
  // renders inline, any other file stays as a clickable download link, so
  // mixed text/media structure survives (text → image → text → file).
  // Capture phase: the editor's own paste handlers must not see the files.
  const descriptionEditorRef = useRef<DescriptionEditorHandle | null>(null);
  const onDescriptionPaste = (event: React.ClipboardEvent) => {
    if (readOnly || !card) return;
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    setPasteQuota(undefined);
    const editor = descriptionEditorRef.current;
    void (async () => {
      let ok = 0;
      for (const file of files) {
        try {
          const attachment = await api.uploadAttachment(card.id, file, {
            description: true,
          });
          if (
            editor !== descriptionEditorRef.current ||
            liveCardIdRef.current !== card.id
          )
            return;
          editor?.insertMarkdown(embedMarkdown(file, attachment));
          ok += 1;
        } catch (error) {
          if (
            editor !== descriptionEditorRef.current ||
            liveCardIdRef.current !== card.id
          )
            return;
          const message = quotaMessage(error);
          if (message) {
            setPasteQuota(message);
            return;
          }
          if (
            error instanceof ApiError &&
            error.status === 413 &&
            !error.quotaRefused
          ) {
            toast.error(
              t("card.attachments.tooLarge", {
                max: LIMITS.attachmentSize / 1024 / 1024,
              }),
            );
          } else if (
            !localTransport &&
            error instanceof ApiError &&
            error.status === 0
          ) {
            // Offline board: nothing to upload the blob to.
            toast.error(t("card.attachments.pasteOffline"));
            return;
          } else {
            toast.error(t("card.attachments.uploadError"));
          }
        }
      }
      if (ok > 0) {
        toast.success(
          t("card.attachments.pasted", {
            name: files[0]?.name ?? "",
          }),
        );
      }
    })();
  };
  // Switching cards or closing the dialog unmounts the editor without a
  // blur — the per-card cleanup is what saves the staged draft.
  useEffect(() => {
    const flush = () => flushDescriptionRef.current();
    return flush;
  }, [cardId]);

  // Title grows with its content (Jira-style) instead of reserving three
  // blank rows: one line at rest, a scrollbar past four rows.
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const titleReceivedFocus = useRef(false);
  // Local title draft (TASK-150, C8): keystrokes stay here, the store sees
  // one quietly-stamped write after an idle gap (or on blur/close), so typing
  // the title no longer re-renders the description editor.
  const [titleDraft, setTitleDraft] = useState("");
  const titleDraftRef = useRef("");
  const titleTargetRef = useRef<string | null>(null);
  const titleTimerRef = useRef<number | null>(null);
  // What the draft was based on (TASK-156): a stored title that differs from
  // it while the user is typing is a foreign rename, not our own echo.
  const titleSeenRef = useRef("");
  // The last non-blank local title while a foreign rename is unresolved.
  // Clearing the field must not destroy the "Mine" choice behind Keep mine.
  const titleMineRef = useRef("");
  const titleDirtyRef = useRef(false);
  const titleConflictRef = useRef(false);
  const [titleConflict, setTitleConflict] = useState(false);
  const [titleQuota, setTitleQuota] = useState<string>();
  const flushTitle = useCallback(
    (force = false) => {
      if (titleTimerRef.current !== null) {
        window.clearTimeout(titleTimerRef.current);
        titleTimerRef.current = null;
      }
      const target = titleTargetRef.current;
      titleTargetRef.current = null;
      if (!target) return;
      const value = titleDraftRef.current;
      const trimmed = value.trim();
      // A card always has a name (QA-14). Clearing the field reverts the
      // draft instead of writing an empty title: the shared validator and
      // reducer refuse blank titles too, so this is the friendly UI half.
      if (trimmed === "") {
        if (!titleConflictRef.current)
          localTransport?.recordDraft(target, "title", null);
        // Use the title currently stored on the card, not a stale draft
        // baseline. A foreign rename is never dismissed by a blank submit:
        // the conflict banner stays until the user chooses reload/keep.
        const stored = board?.cards[target]?.title ?? titleSeenRef.current;
        titleSeenRef.current = stored;
        titleDraftRef.current = stored;
        setTitleDraft(stored);
        titleDirtyRef.current = false;
        return;
      }
      if (!force && titleConflictRef.current) {
        // Never overwrite the other writer's newer title on blur/close.
        rememberDraft(heldTitles, draftKey(target), value);
        return;
      }
      heldTitles.delete(draftKey(target));
      titleMineRef.current = "";
      titleSeenRef.current = trimmed;
      titleDirtyRef.current = false;
      titleConflictRef.current = false;
      setTitleConflict(false);
      setTitleQuota(undefined);
      saveField(target, { title: trimmed }, (key, active, message) => {
        const draft =
          active && titleDirtyRef.current && titleDraftRef.current.trim()
            ? titleDraftRef.current
            : value;
        rememberDraft(heldTitles, key, draft, message);
        if (!active) return;
        titleDraftRef.current = draft;
        titleDirtyRef.current = true;
        titleConflictRef.current = true;
        setTitleDraft(draft);
        setTitleQuota(message);
        setTitleConflict(true);
      });
    },
    [board?.cards, draftKey, saveField],
  );
  const flushTitleRef = useRef(flushTitle);
  useEffect(() => {
    flushTitleRef.current = flushTitle;
  }, [flushTitle]);
  // A native close request need not blur the field or unmount the dialog.
  useEffect(() => {
    if (localTransport)
      return registerDraftFlush(() => flushTitleRef.current());
  }, [registerDraftFlush]);
  // Closing/switching unmounts the field without a blur — commit here (but
  // never over an unresolved foreign rename).
  useEffect(
    () => () => {
      flushTitleRef.current();
    },
    [cardId, open],
  );
  useEffect(() => {
    if (!cardId) return;
    const key = draftKey(cardId);
    const stored = board?.cards[cardId]?.title ?? "";
    const restored = heldTitles.get(key);
    const held = restored?.value;
    setTitleQuota(restored?.refusal);
    titleSeenRef.current = stored;
    titleDirtyRef.current = held !== undefined;
    titleTargetRef.current = held !== undefined ? cardId : null;
    titleConflictRef.current = held !== undefined;
    titleMineRef.current = "";
    setTitleConflict(held !== undefined);
    if (titleTimerRef.current !== null) {
      window.clearTimeout(titleTimerRef.current);
      titleTimerRef.current = null;
    }
    titleDraftRef.current = held ?? stored;
    setTitleDraft(held ?? stored);
    // Only a card/board switch reseeds; live writes are handled by the
    // external-change effect below so a draft is never lost to a re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardId, open, board?.id]);
  // A stored title that moved away from the draft's base is a foreign rename.
  useEffect(() => {
    if (!cardId || !open) return;
    const stored = board?.cards[cardId]?.title;
    if (stored === undefined || stored === titleSeenRef.current) return;
    if (!titleDirtyRef.current && !titleConflictRef.current) {
      titleSeenRef.current = stored;
      titleDraftRef.current = stored;
      setTitleDraft(stored);
      return;
    }
    // Keep the local text and stop the timer; the user chooses reload/keep.
    if (titleTimerRef.current !== null) {
      window.clearTimeout(titleTimerRef.current);
      titleTimerRef.current = null;
    }
    titleConflictRef.current = true;
    setTitleConflict(true);
  }, [board?.cards, cardId, open]);
  const reloadTitle = () => {
    if (!cardId) return;
    localTransport?.recordDraft(cardId, "title", null);
    const stored = board?.cards[cardId]?.title ?? "";
    heldTitles.delete(draftKey(cardId));
    setTitleQuota(undefined);
    titleTargetRef.current = null;
    titleSeenRef.current = stored;
    titleDraftRef.current = stored;
    titleDirtyRef.current = false;
    titleConflictRef.current = false;
    titleMineRef.current = "";
    setTitleConflict(false);
    setTitleDraft(stored);
  };
  const keepMyTitle = () => {
    if (!cardId) return;
    const mine =
      titleMineRef.current.trim() !== ""
        ? titleMineRef.current
        : titleDraftRef.current;
    if (mine.trim() !== "") {
      titleTargetRef.current = cardId;
      titleDraftRef.current = mine;
      setTitleDraft(mine);
      titleConflictRef.current = false;
      setTitleConflict(false);
      flushTitleRef.current(true);
      return;
    }
    titleTargetRef.current = cardId;
    titleConflictRef.current = false;
    setTitleConflict(false);
    flushTitleRef.current(true);
  };
  const onTitleChange = (value: string) => {
    if (readOnly || !cardId) return;
    if (value.trim() || !titleConflictRef.current)
      localTransport?.recordDraft(cardId, "title", value);
    // A blank submit during an unresolved foreign rename still leaves the
    // pre-blank local text available for Keep mine.
    if (
      titleConflictRef.current &&
      value.trim() === "" &&
      titleDraftRef.current.trim() !== ""
    ) {
      titleMineRef.current = titleDraftRef.current;
    } else if (titleConflictRef.current && value.trim() !== "") {
      titleMineRef.current = value;
    }
    titleDraftRef.current = value;
    titleDirtyRef.current = true;
    titleTargetRef.current = cardId;
    setTitleDraft(value);
    if (titleTimerRef.current !== null) {
      window.clearTimeout(titleTimerRef.current);
      titleTimerRef.current = null;
    }
    // A blank draft must not be written or reverted under the user's hands
    // while they are still editing: the hint explains the rule, and blur or
    // close restores the stored title (QA-14 review).
    if (titleConflictRef.current || value.trim() === "") return;
    titleTimerRef.current = window.setTimeout(() => {
      titleTimerRef.current = null;
      flushTitleRef.current();
    }, TITLE_COMMIT_DELAY_MS);
  };
  const titleText = titleDraft;
  // The title input mounts only after the detail read; include that transition
  // or the first measurement runs while titleRef is still null.
  const titleInputMounted = card !== undefined && hasCardDetail(card);
  useLayoutEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    const measure = () => {
      // Width changes (panel slide, viewport resize, font load) change the
      // wrap count; recalc instead of keeping a stale overflow decision.
      el.style.height = "auto";
      // scrollHeight excludes the border while the CSS height is border-box.
      const borders = el.offsetHeight - el.clientHeight;
      const needed = el.scrollHeight + borders;
      el.style.height = `${Math.min(needed, TITLE_MAX_HEIGHT)}px`;
      el.style.overflowY = needed > TITLE_MAX_HEIGHT ? "auto" : "hidden";
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [cardId, open, titleInputMounted, titleText]);

  // The editor is memoized, so its `onChange` must keep one identity for the
  // whole card session (TASK-156): the latest closure is read through a ref.
  const descriptionChangeRef = useRef<(description: string) => void>(() => {});
  const onDescriptionChange = useCallback((description: string) => {
    descriptionChangeRef.current(description);
  }, []);
  const commitDescriptionChange = (description: string): void => {
    if (!card) return;
    const clamped = description.slice(0, LIMITS.description);
    localTransport?.recordDraft(card.id, "description", clamped);
    if (description.length > LIMITS.description) {
      if (!overLimitRef.current) {
        overLimitRef.current = true;
        toast.error(t("limits.exceeded", { limit: LIMITS.description }));
      }
      if (descriptionSync.conflict) {
        // Unresolved conflict: stage the clamped text and never commit behind
        // the other writer's back.
        descriptionDraftRef.current = {
          cardId: card.id,
          value: clamped,
        };
        rememberDraft(conflictedDrafts, draftKey(card.id), clamped);
        return;
      }
      // Oversized pastes clamp immediately — this path still commits right
      // away, staging stays empty.
      descriptionDraftRef.current = { cardId: card.id, value: clamped };
      flushStagedDescription();
      setOverflowTick((n) => n + 1);
      return;
    }
    overLimitRef.current = false;
    // Stage only: one UPDATE_CARD lands on blur / card switch / dialog close,
    // not one per pause in typing.
    descriptionDraftRef.current = {
      cardId: card.id,
      value: description,
    };
    if (descriptionSync.conflict) {
      rememberDraft(conflictedDrafts, draftKey(card.id), description);
    }
    if (!descriptionSync.dirty) {
      setDescriptionSync((prev) =>
        prev.dirty ? prev : { ...prev, dirty: true },
      );
    }
  };
  // Ref writes are effect-only (TASK-156): the memoized editor sees the
  // latest handler from the next render without a new `onChange` identity.
  useEffect(() => {
    descriptionChangeRef.current = commitDescriptionChange;
  });

  /**
   * TASK-177.9 (G-13): put a detached description file back by appending its
   * inline markdown to the description. The staged draft (if the user was
   * typing) is the base, so restoring never drops unsaved text. One
   * `UPDATE_CARD` persists the body; the server's description reconcile then
   * clears `descriptionDetached` and the file returns to the normal list.
   *
   * The promise resolves only after the command is accepted, so the caller
   * (CardAttachments) keeps the bin row and the spinner until the save lands.
   * A card switch during the await aborts before touching the new card's
   * draft, and a failed save puts the staged draft back.
   */
  const restoreAttachmentToDescription = async (
    attachment: AttachmentDto,
  ): Promise<RestoreAttachmentOutcome> => {
    if (!card || readOnly || liveCardIdRef.current !== card.id) {
      return { ok: false, reason: "stale" };
    }
    // An unresolved foreign edit owns the description: appending now would
    // silently overwrite the other writer's text.
    if (descriptionSync.conflict) return { ok: false, reason: "conflict" };
    const draft = descriptionDraftRef.current;
    if (draft !== null && draft.cardId !== card.id) {
      return { ok: false, reason: "stale" };
    }
    const current = draft?.value ?? card.description ?? "";
    // A stale "removed" row may point at a file the description already
    // references (a teammate restored it): never append a duplicate. If the
    // reference exists only in the unsaved draft, save that draft so the
    // server reconciles it instead of pretending the restore is done.
    let next: string;
    if (hasAttachmentReference(current, attachment.id)) {
      if (draft === null) return { ok: true, alreadyReferenced: true };
      next = current.replace(/\s+$/, "");
    } else {
      next = appendAttachmentMarkdown(current, attachment);
    }
    if (next.length > LIMITS.description) {
      return { ok: false, reason: "limit" };
    }
    descriptionDraftRef.current = null;
    conflictedDrafts.delete(draftKey(card.id));
    setHeldDraft(null);
    setDescriptionSync((prev) => ({
      ...prev,
      seen: next,
      dirty: false,
      conflict: false,
      epoch: prev.epoch + 1,
    }));
    let saved: boolean;
    let refusal: string | undefined;
    try {
      saved = await updateCardAndWait(
        card.id,
        { description: next },
        {
          onQuota: (details) => {
            refusal = quotaMessage(details);
          },
        },
      );
    } catch {
      saved = false;
    }
    // The dialog now shows another card: its editor state belongs to that
    // card, so the old restore must not touch it.
    if (saved && draft)
      localTransport?.recordDraft(card.id, "description", null, draft.value);
    if (liveCardIdRef.current !== card.id) {
      return { ok: false, reason: "stale" };
    }
    if (saved === false) {
      // The command rolled the optimistic text back. Keep anything typed
      // during the await; otherwise re-stage the draft that existed before
      // the restore, so a failure never eats the user's text.
      const staged = descriptionDraftRef.current ?? draft;
      if (staged !== null && staged.cardId === card.id) {
        descriptionDraftRef.current = staged;
        setHeldDraft(staged.value);
        setDescriptionSync((prev) => ({
          ...prev,
          seen: card.description ?? "",
          dirty: true,
          conflict: false,
          epoch: prev.epoch + 1,
        }));
      } else {
        setDescriptionSync((prev) => ({
          ...prev,
          seen: card.description ?? "",
          dirty: false,
          conflict: false,
          epoch: prev.epoch + 1,
        }));
      }
      return { ok: false, reason: "error", message: refusal };
    }
    return { ok: true };
  };

  // TASK-200.9: a card opened from a summary/page has title and list fields
  // only. Fetch its description/checklists/links before mounting the editor:
  // the description editor is uncontrolled and reads its value once.
  useEffect(() => {
    if (!open || !boardId || !cardId) return;
    const cached = cardById(board?.cards, cardId);
    if (
      hasCardDetail(cached) &&
      cached?.readModel?.reverseLinksStale !== true
    ) {
      return;
    }
    let cancelled = false;
    void loadCardDetail(boardId, cardId, { reportNotFound: true })
      .then((loaded) => {
        // NotFound differs from a network failure: only the server's null
        // answer switches the loading surface to the deleted state.
        if (!cancelled && loaded === null) setMissingDetailFor(cardId);
      })
      .catch((error: unknown) => {
        if (!cancelled)
          setDetailError({
            cardId,
            missing:
              error instanceof ApiError &&
              (error.status === 403 || error.status === 404),
          });
      });
    return () => {
      cancelled = true;
    };
    // Link facts can change without a card stamp, so the dialog also
    // re-runs when the read-model flags say the reverse rows are stale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    open,
    boardId,
    cardId,
    detailRetryTick,
    card?.updatedAt,
    card?.readModel?.detailLoaded,
    card?.readModel?.reverseLinksStale,
    loadCardDetail,
  ]);

  // Every early state keeps the same surface as the loaded card: the panel
  // may not collapse to a centered modal or to an empty outlet.
  const emptyPanel = (title: string, description: string) =>
    inPanel ? (
      <WorkspacePanel
        id="card"
        title={t("card.detailsTitle")}
        subtitle={board?.title}
        icon={SquareKanban}
        role="dialog"
        ariaLabel={t("card.detailsTitle")}
        testId="card-dialog"
        closeLabel={t("common.close")}
      >
        <RecoveryNotice
          kind="missing"
          testId="card-panel-empty"
          title={title}
          detail={description}
          actions={
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              {t("recovery.backToBoard")}
            </Button>
          }
        />
      </WorkspacePanel>
    ) : (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    );

  const retryDetail = () => {
    setDetailError(undefined);
    setDetailRetryTick((tick) => tick + 1);
  };
  const detailErrorNotice = (
    <RecoveryNotice
      kind="connection"
      testId="card-detail-error"
      title={t("card.loadError")}
      actions={
        <Button type="button" variant="outline" size="sm" onClick={retryDetail}>
          {t("sync.retry")}
        </Button>
      }
    />
  );
  const detailErrorSurface = () =>
    inPanel ? (
      <WorkspacePanel
        id="card"
        title={t("card.detailsTitle")}
        subtitle={board?.title}
        icon={SquareKanban}
        role="dialog"
        ariaLabel={t("card.detailsTitle")}
        testId="card-dialog"
        closeLabel={t("common.close")}
      >
        {detailErrorNotice}
      </WorkspacePanel>
    ) : (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("card.detailsTitle")}</DialogTitle>
          </DialogHeader>
          {detailErrorNotice}
        </DialogContent>
      </Dialog>
    );

  const loadingSurface = () =>
    inPanel ? (
      <WorkspacePanel
        id="card"
        title={t("card.detailsTitle")}
        subtitle={board?.title}
        icon={SquareKanban}
        role="dialog"
        ariaLabel={t("card.detailsTitle")}
        testId="card-dialog"
        closeLabel={t("common.close")}
        flush
      >
        <div className="space-y-3 p-4" data-testid="card-detail-loading">
          <p className="text-ui-meta text-muted-foreground">
            {t("card.loading")}
          </p>
          <CardDescriptionSkeleton />
        </div>
      </WorkspacePanel>
    ) : (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("card.detailsTitle")}</DialogTitle>
            <DialogDescription>{t("card.loading")}</DialogDescription>
          </DialogHeader>
          <div data-testid="card-detail-loading">
            <CardDescriptionSkeleton />
          </div>
        </DialogContent>
      </Dialog>
    );

  if (!board || !cardId) {
    // Dialog stays closed when there's nothing to show.
    return emptyPanel(t("card.notFoundTitle"), t("card.notFoundDesc"));
  }

  if (!card) {
    if (detailErrorFor === cardId) {
      if (detailError?.missing)
        return emptyPanel(t("card.notFound"), t("recovery.missingItemHint"));
      return detailErrorSurface();
    }
    // A direct link may point at a card outside the loaded summary page; the
    // detail read decides between "still loading" and "deleted". A card this
    // surface already showed and that then left the store is deleted now.
    const gone = missingDetailFor === cardId || seenCardFor === cardId;
    return gone
      ? emptyPanel(t("card.notFound"), t("recovery.missingItemHint"))
      : loadingSurface();
  }

  const cardUrl = appShareUrl(cardPath(board.id, card.id, card.issueKey));
  const copyLink = (
    <CopyCardLinkButton key={card.id} url={cardUrl} issueKey={card.issueKey} />
  );

  // The summary is enough to frame the surface (title/close), but every
  // editor below expects its own fields. Keep the sections out until the
  // single detail read lands so an empty uncontrolled editor can never
  // overwrite a description that was only not loaded yet.
  if (!hasCardDetail(card)) {
    if (inPanel) {
      return (
        <WorkspacePanel
          id="card"
          title={card.issueKey ?? t("card.detailsTitle")}
          titleAction={copyLink}
          subtitle={board.title}
          icon={SquareKanban}
          role="dialog"
          ariaLabel={t("card.detailsTitle")}
          testId="card-dialog"
          closeLabel={t("common.close")}
          flush
        >
          <div className="space-y-3 p-4" data-testid="card-detail-loading">
            <h3 className="text-ui-title font-bold tracking-[-0.02em] wrap-anywhere">
              {card.title}
            </h3>
            {detailErrorFor === cardId ? (
              detailErrorNotice
            ) : (
              <>
                <p className="text-ui-meta text-muted-foreground">
                  {t("card.loading")}
                </p>
                <CardDescriptionSkeleton />
              </>
            )}
          </div>
        </WorkspacePanel>
      );
    }
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          className="card-details-dialog h-[calc(100dvh-2rem)] w-[calc(100vw-1.5rem)] gap-0 overflow-hidden sm:max-w-5xl"
          closeClassName="right-[max(0.75rem,env(safe-area-inset-right))] top-[max(0.75rem,env(safe-area-inset-top))] flex h-11 w-11 items-center justify-center md:h-11 md:w-11 lg:h-8 lg:w-8"
        >
          <DialogHeader className="shrink-0 pr-16 text-left">
            <DialogTitle className="truncate">{card.title}</DialogTitle>
            <DialogDescription>{t("card.loading")}</DialogDescription>
          </DialogHeader>
          <div
            className="min-h-0 flex-1 px-4 py-4"
            data-testid="card-detail-loading"
          >
            {detailErrorFor === cardId ? (
              detailErrorNotice
            ) : (
              <CardDescriptionSkeleton />
            )}
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  const currentColumn = board.columns.find((col) =>
    col.cardIds.includes(card.id),
  );

  // The duplicate lands in the card's own column — it is blocked when that
  // column cannot take another card (hard limit or WIP), so the button
  // says so up front instead of doing nothing.
  const duplicateDisabled = currentColumn ? isColumnFull(currentColumn) : true;
  const duplicateDisabledReason =
    currentColumn?.wipLimit !== undefined &&
    currentColumn.cardIds.length >= currentColumn.wipLimit
      ? t("column.wipLimitReached", { limit: currentColumn.wipLimit })
      : t("limits.columnFull", { limit: LIMITS.cardsPerColumn });

  const handleDelete = () => {
    deleteCard(card.id);
    onOpenChange(false);
  };

  // Keep the original open until the host has admitted the copy.
  const handleDuplicate = async () => {
    if (duplicateRequest.current) return;
    const title = t("card.duplicateTitle", { title: card.title });
    if (!formatQuotaError && !localTransport) {
      duplicateCard(card.id, title);
      onOpenChange(false);
      return;
    }

    const request = Symbol();
    duplicateRequest.current = request;
    setDuplicatePending(true);
    setDuplicateFailure(undefined);
    try {
      const committed = await duplicateCard(card.id, title, {
        onQuota: (quota) => {
          if (duplicateRequest.current !== request) return;
          const message = quotaMessage(quota);
          if (!message) return;
          setDuplicateFailure({ cardId: card.id, message });
          if (document.activeElement === document.body) {
            duplicateAction.current?.focus({ preventScroll: true });
          }
        },
      });
      if (duplicateRequest.current === request && committed !== false)
        onOpenChange(false);
    } finally {
      if (duplicateRequest.current === request) {
        duplicateRequest.current = null;
        setDuplicatePending(false);
      }
    }
  };
  const duplicateMessage =
    duplicateFailure?.cardId === card.id ? duplicateFailure.message : undefined;

  const handleCreateLabel = (name: string, color: LabelColor) => {
    const label = { id: createId(), name, color };
    addLabel(label);
    if (card) toggleCardLabel(card.id, label.id);
  };

  const handleMove = (columnId: string) => {
    const target = board.columns.find((col) => col.id === columnId);
    if (!target || !currentColumn) return;
    const reason = boardMoveBlockReason(board, card.id, target, role, t);
    if (reason !== null) {
      toast.error(reason);
      return;
    }
    moveCard(card.id, currentColumn.id, columnId, target.cardIds.length);
  };

  // Archive keeps the dialog open: the card is still here (archived cards
  // stay in `board.cards`), so the sidebar offers "Unarchive" and the user
  // can put it right back without hunting through the archive (TASK-18.1).
  const handleArchive = () => {
    archiveCard(card.id);
  };

  // Restore keeps the dialog open so the user sees the card back on board.
  const handleRestore = (columnId: string) => {
    focusColumnAfterRestore.current = true;
    unarchiveCard(card.id, columnId);
  };

  // The same actions menu serves both surfaces: floating in the dialog
  // header and inline in the workspace-panel header.
  const copyLinkFromMenu = async () => {
    const ok = await copyText(cardUrl);
    if (ok) toast.success(t("card.linkCopied"));
    else toast.error(t("card.linkCopyError"));
  };
  const cardActionsMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={duplicateAction}
          variant="ghost"
          size="icon"
          className="h-8 w-8 max-lg:h-11 max-lg:w-11"
          aria-label={t("card.actions")}
          aria-describedby={duplicateMessage ? duplicateErrorId : undefined}
        >
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem onSelect={() => void copyLinkFromMenu()}>
          <Copy className="h-4 w-4" />
          {t(localTransport ? "desktop.copyInternalLink" : "card.copyLink")}
        </DropdownMenuItem>
        {!localTransport && (
          <DropdownMenuItem
            onSelect={() =>
              window.open(cardUrl, "_blank", "noopener,noreferrer")
            }
          >
            <ExternalLink className="h-4 w-4" />
            {t("card.menu.openNewTab")}
          </DropdownMenuItem>
        )}
        {!readOnly && !card.archivedAt && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              // Keep the item focusable: a truly disabled menu item
              // skips keyboard focus, so neither keyboard nor touch
              // users could learn why duplication is unavailable.
              aria-disabled={duplicateDisabled || duplicatePending || undefined}
              className={duplicateDisabled ? "opacity-50" : undefined}
              title={duplicateDisabled ? duplicateDisabledReason : undefined}
              onSelect={
                duplicateDisabled
                  ? () => toast.info(duplicateDisabledReason)
                  : () => void handleDuplicate()
              }
            >
              <CopyPlus className="h-4 w-4" />
              {t("card.duplicate")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={handleArchive}>
              <Archive className="h-4 w-4" />
              {t("card.archive")}
            </DropdownMenuItem>
          </>
        )}
        {!readOnly && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => setDeleteConfirm(true)}
            >
              <Trash2 className="h-4 w-4" />
              {card.archivedAt ? t("card.deleteForever") : t("card.delete")}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  // Card heading shared by the dialog and the workspace panel.
  const cardHeading = (
    <>
      {duplicateMessage && (
        <QuotaRefusalMessage id={duplicateErrorId} message={duplicateMessage} />
      )}
      {board?.archivedAt !== undefined ? (
        <ArchivedBoardNotice
          boardId={board.id}
          className="mb-2"
          onOpenArchive={() => setArchiveOpen(true)}
          onRestored={() =>
            window.requestAnimationFrame(() => titleRef.current?.focus())
          }
        />
      ) : null}
      <div className="space-y-1.5" data-workspace-toast-header="">
        <label htmlFor="card-title-input" className="sr-only">
          {t("card.titleLabel")}
        </label>
        <div className="card-title-row group/title flex w-fit max-w-full items-start gap-0">
          <div className="grid w-max min-w-0 max-w-[calc(100%-1.75rem)] grid-cols-[minmax(0,1fr)]">
            <span
              aria-hidden="true"
              style={{ maxHeight: TITLE_MAX_HEIGHT }}
              className="invisible col-start-1 row-start-1 w-max max-w-full overflow-hidden whitespace-pre-wrap break-words border border-transparent px-2 py-2 text-xl font-semibold"
            >
              {titleDraft || t("card.titlePlaceholder")}
            </span>
            <Textarea
              id="card-title-input"
              ref={titleRef}
              name="card-title"
              // The panel focuses its heading first; focusing the field
              // in a freshly revealed drawer would jump the board.
              autoFocus={!inPanel}
              readOnly={readOnly}
              value={titleDraft}
              maxLength={LIMITS.cardTitle}
              onChange={(e) => {
                onTitleChange(e.target.value);
              }}
              onBlur={() => {
                if (!readOnly) flushTitle();
              }}
              onFocus={(event) => {
                // WebView2 can send a late focus event after the native
                // resume handler has restored the editor's saved range.
                if (!localTransport || !titleReceivedFocus.current)
                  event.currentTarget.select();
                titleReceivedFocus.current = true;
              }}
              rows={1}
              className="col-start-1 row-start-1 min-h-10 min-w-0 resize-none break-words border-transparent bg-transparent px-2 text-xl font-semibold shadow-none focus-visible:ring-0 focus-visible:ring-offset-0"
              placeholder={t("card.titlePlaceholder")}
              aria-describedby={
                [
                  !readOnly && titleDraft.trim() === ""
                    ? "card-title-blank-hint"
                    : null,
                  showRemaining(titleDraft.length, LIMITS.cardTitle)
                    ? "card-title-counter"
                    : null,
                  titleConflict && !readOnly
                    ? "card-title-conflict-hint"
                    : null,
                ]
                  .filter((id): id is string => id !== null)
                  .join(" ") || undefined
              }
            />
          </div>
        </div>
        {/* Live counter appears only near the limit — constant
                  character counts are noise for a 300-char title. */}
        <LimitCounter
          id="card-title-counter"
          length={titleDraft.length}
          limit={LIMITS.cardTitle}
          testId="card-title-counter"
        />
        {!readOnly && titleDraft.trim() === "" ? (
          <p
            id="card-title-blank-hint"
            role="status"
            aria-live="polite"
            data-testid="card-title-blank-hint"
            className="text-ui-label text-amber-700 dark:text-amber-400"
          >
            {t(
              (card?.title ?? "").trim() === ""
                ? "card.titleBlankHintAdd"
                : "card.titleBlankHint",
            )}
          </p>
        ) : null}
        {titleConflict && !readOnly ? (
          <div
            role="alert"
            data-testid="card-title-conflict"
            className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-ui-body text-foreground"
          >
            <span id="card-title-conflict-hint" className="min-w-0 flex-1">
              {titleQuota ?? t("card.titleConflict")}
            </span>
            <p
              className="w-full break-words"
              data-testid="card-title-conflict-saved"
            >
              {t("card.titleSavedValue", { title: card.title })}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7"
              data-testid="card-title-conflict-reload"
              onClick={reloadTitle}
            >
              {t("card.descriptionConflictReload")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7"
              data-testid="card-title-conflict-keep"
              onClick={keepMyTitle}
            >
              {t("card.descriptionConflictKeep")}
            </Button>
          </div>
        ) : null}
      </div>
      <div className="space-y-1.5 pl-2">
        <span className="sr-only">{t("card.labelLabel")}</span>
        <div className="flex flex-wrap items-center gap-2">
          <LabelPicker
            labels={board.labels}
            selected={card.labelIds}
            // While the full picker is open its buttons own the label
            // names; keep the header chips display-only so the same
            // label is not exposed as two competing controls.
            readOnly={readOnly || labelPickerOpen}
            chipsOnly
            onToggle={(labelId) => toggleCardLabel(card.id, labelId)}
            onCreate={() => {}}
            onRename={() => {}}
            onRecolor={() => {}}
            onDelete={() => {}}
          />
          {!readOnly && (
            <Popover open={labelPickerOpen} onOpenChange={setLabelPickerOpen}>
              <PopoverTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 rounded-md px-2 text-ui-label text-muted-foreground"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t("card.menu.labels")}
                </Button>
              </PopoverTrigger>
              <PopoverContent
                align="start"
                className="w-80 max-w-[calc(100vw-3rem)]"
              >
                <LabelPicker
                  labels={board.labels}
                  selected={card.labelIds}
                  readOnly={readOnly}
                  onToggle={(labelId) => toggleCardLabel(card.id, labelId)}
                  onCreate={handleCreateLabel}
                  onRename={renameLabel}
                  onRecolor={setLabelColor}
                  onDelete={deleteLabel}
                />
              </PopoverContent>
            </Popover>
          )}
        </div>
      </div>
    </>
  );

  // Card fields shared by the dialog and the workspace panel. The dialog
  // keeps the two-column arrangement; the narrower panel stacks the same
  // sections instead of squeezing the editor.
  const cardDetails = (
    <div
      className={cn(
        "grid min-w-0",
        !inPanel && "md:grid-cols-[minmax(0,1fr)_320px]",
      )}
    >
      <aside
        aria-label={t("card.properties")}
        className={cn(
          "card-details-properties space-y-3 border-b border-border/60 bg-muted/20 py-4",
          inPanel
            ? "px-4"
            : "px-6 md:col-start-2 md:row-start-1 md:border-b-0 md:border-l md:py-5",
        )}
      >
        {card.archivedAt && !readOnly ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                <ArchiveRestore className="h-4 w-4" />
                {t("card.unarchive")}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="w-48"
              onCloseAutoFocus={(event) => {
                if (!focusColumnAfterRestore.current) return;
                focusColumnAfterRestore.current = false;
                event.preventDefault();
                (columnAction.current ?? titleRef.current)?.focus({
                  preventScroll: true,
                });
              }}
            >
              <DropdownMenuLabel>{t("card.restoreTo")}</DropdownMenuLabel>
              {board.columns.map((column) => {
                const reason = restoreTargetBlockReason(
                  board,
                  card,
                  column,
                  role,
                  t,
                );
                return (
                  <DropdownMenuItem
                    key={column.id}
                    disabled={reason !== null}
                    title={reason ?? undefined}
                    onSelect={() => handleRestore(column.id)}
                  >
                    <span className="truncate">{column.title}</span>
                    {column.wipLimit !== undefined && (
                      <span className="ml-auto pl-2 text-ui-meta tabular-nums text-muted-foreground">
                        {column.cardIds.length}/{column.wipLimit}
                      </span>
                    )}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {!readOnly && !card.archivedAt && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-ui-label font-medium text-muted-foreground">
              {t("card.columnLabel")}
            </span>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  ref={columnAction}
                  variant="outline"
                  size="sm"
                  className="text-ui-label"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5" />
                  {currentColumn?.title ?? "—"}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuLabel>{t("card.moveTo")}</DropdownMenuLabel>
                {board.columns.map((column) => {
                  const current = column.id === currentColumn?.id;
                  const reason = current
                    ? null
                    : moveTargetBlockReason(
                        {
                          workflow: board.workflow,
                          card,
                          fromColumnId: currentColumn?.id ?? column.id,
                          fromTitle: currentColumn?.title ?? "",
                          target: column,
                          role,
                        },
                        t,
                      );
                  return (
                    <DropdownMenuItem
                      key={column.id}
                      disabled={current || reason !== null}
                      title={reason ?? undefined}
                      onSelect={() => handleMove(column.id)}
                      data-testid={`card-dialog-move-${column.id}`}
                      className="items-start"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">
                          {current ? "✓ " : ""}
                          {column.title}
                        </span>
                        {reason ? (
                          <span
                            className="block whitespace-normal text-ui-body leading-snug text-muted-foreground"
                            data-testid={`card-dialog-move-reason-${column.id}`}
                          >
                            {reason}
                          </span>
                        ) : null}
                      </span>
                      {column.wipLimit !== undefined && (
                        <span className="ml-auto pl-2 text-ui-meta tabular-nums text-muted-foreground">
                          {column.cardIds.length}/{column.wipLimit}
                        </span>
                      )}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}

        <CardPriority
          cardId={card.id}
          priority={card.priority}
          readOnly={readOnly}
        />

        <CardDueDate
          cardId={card.id}
          dueDate={card.dueDate}
          readOnly={readOnly}
        />

        {localTransport ? (
          <PersonalAssignment
            cardId={card.id}
            userId={user?.id}
            assigned={!!card.assigneeId}
            readOnly={readOnly}
          />
        ) : (
          <CardAssignee
            boardId={board.id}
            cardId={card.id}
            assigneeId={card.assigneeId}
            readOnly={readOnly}
          />
        )}

        <CardEpic
          key={card.id}
          board={board}
          card={card}
          readOnly={readOnly}
          onNewOpenChange={onNewEpicOpenChange}
        />

        {readOnly ? null : (
          <>
            <CardCoverPicker cardId={card.id} cover={card.cover} />
          </>
        )}

        <div
          className="col-span-full space-y-1 border-t border-border/60 pt-3 text-ui-meta text-muted-foreground"
          data-testid="card-dates"
        >
          <p>
            {t("card.created", {
              date: formatDate(card.createdAt, lang, hour12),
            })}
          </p>
          {card.updatedAt > card.createdAt && (
            <p>
              {t("card.updated", {
                date: formatDate(card.updatedAt, lang, hour12),
              })}
            </p>
          )}
        </div>
      </aside>
      <div
        ref={contentRef}
        data-testid="card-dialog-content"
        className={cn(
          "min-w-0 space-y-6 py-5",
          inPanel ? "px-4" : "px-6 md:col-start-1 md:row-start-1",
        )}
      >
        <CollapsibleSection
          title={t("card.descriptionLabel")}
          testId="card-description-toggle"
          contentClassName="mt-1.5 space-y-1.5"
        >
          {/* WYSIWYG Markdown (MDXEditor) — formatting lives in the
                  editor toolbar; no separate preview toggle needed. The
                  editor surface can't take maxLength (contenteditable), so
                  oversized pastes are clamped here with a visible toast. */}
          <Suspense
            fallback={
              /* Same footprint as the empty editor (toolbar + body)
                     so the dialog rows don't jump while the chunk streams
                     in (first open only). */
              <SkeletonRegion
                label={t("card.description.loading")}
                testId="card-description-skeleton"
              >
                <CardDescriptionSkeleton />
              </SkeletonRegion>
            }
          >
            {/* The blur wrapper closes the staging window: leaving the
                    editor is what commits the description. */}
            {descriptionSync.conflict && !readOnly ? (
              <div
                role="alert"
                data-testid="card-description-conflict"
                className="mb-1.5 flex flex-wrap items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-ui-body text-foreground"
              >
                <span className="min-w-0 flex-1">
                  {descriptionQuota ?? t("card.descriptionConflict")}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7"
                  data-testid="card-description-conflict-reload"
                  onClick={reloadDescription}
                >
                  {t("card.descriptionConflictReload")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7"
                  data-testid="card-description-conflict-keep"
                  onClick={keepMyDescription}
                >
                  {t("card.descriptionConflictKeep")}
                </Button>
              </div>
            ) : null}
            <div
              onBlur={() => {
                // A pending conflict is decided by the notice, not by
                // leaving the editor.
                if (!descriptionSync.conflict) flushStagedDescription();
              }}
              onPasteCapture={onDescriptionPaste}
            >
              <MemoDescriptionEditor
                ref={descriptionEditorRef}
                key={`${card.id}:${overflowTick}:${descriptionSync.epoch}`}
                value={
                  heldDraft !== null ? heldDraft : (card.description ?? "")
                }
                readOnly={readOnly}
                onChange={onDescriptionChange}
                placeholder={t("card.descriptionPlaceholder")}
              />
            </div>
            {pasteQuota && !readOnly ? (
              <QuotaRefusalMessage message={pasteQuota} />
            ) : null}
          </Suspense>
          <LimitCounter
            length={(card.description ?? "").length}
            limit={LIMITS.description}
            testId="card-description-counter"
          />
        </CollapsibleSection>

        <CardClaim
          key={`claim:${card.id}`}
          boardId={board.id}
          cardId={card.id}
          claimedBy={card.claimedBy}
          claimedBySessionId={card.claimedBySessionId}
          claimedByTokenId={card.claimedByTokenId}
          leaseUntil={card.leaseUntil}
          role={role}
          userId={user?.id}
          readOnly={readOnly || localTransport !== undefined}
          onReleased={focusTaskSpecControl}
        />

        <CardTaskSpec
          key={`task-spec:${card.id}`}
          cardId={card.id}
          acceptanceCriteria={card.acceptanceCriteria}
          definitionOfDone={card.definitionOfDone}
          canEdit={canEditCardTaskSpec(role, readOnly)}
          onEditingChange={handleTaskSpecEditing}
          onDraftChange={inPanel ? setTaskSpecDirty : undefined}
        />

        <CardLinks
          cardId={card.id}
          board={board}
          readOnly={readOnly}
          showEmpty={linkEditorCardId === card.id}
          onCancel={() => setLinkEditorCardId(null)}
          onAdd={() => {
            setLinkEditorCardId(card.id);
            requestAnimationFrame(() => {
              contentRef.current
                ?.querySelector<HTMLInputElement>(
                  "[data-testid=card-links-input]",
                )
                ?.focus();
            });
          }}
        />

        <CardAttachments
          key={`attachments:${card.id}`}
          cardId={card.id}
          boardId={board.id}
          readOnly={readOnly}
          focusId={focusAttachmentId}
          onOpenAttachment={onOpenAttachment}
          onRestoreToDescription={
            readOnly ? undefined : restoreAttachmentToDescription
          }
        />

        <CardChecklists
          key={`checklists:${card.id}`}
          cardId={card.id}
          checklists={card.checklists ?? []}
          readOnly={readOnly}
        />

        {/* Last on purpose: the thread is the part that grows and
                scrolls, everything above stays put. */}
        <CardActivity
          key={card.id}
          cardId={card.id}
          boardId={board.id}
          updatedAt={card.updatedAt}
          localActivity={card.activity}
          readOnly={readOnly}
          focusCommentId={focusCommentId}
          onOpenCommentHistory={onOpenCommentHistory}
          returnCommentId={returnCommentId}
        />
      </div>
    </div>
  );

  return (
    <>
      {inPanel ? (
        <WorkspacePanel
          id="card"
          title={card.issueKey ?? t("card.detailsTitle")}
          preserveWhenNested
          avoidToastOverlap
          titleAction={copyLink}
          subtitle={board.title}
          icon={SquareKanban}
          role="dialog"
          ariaLabel={t("card.detailsTitle")}
          testId="card-dialog"
          closeLabel={t("common.close")}
          actions={cardActionsMenu}
          viewKey={card.id}
          flush
          onBeforeLeave={taskSpecDirty ? setTaskSpecLeave : undefined}
          onEscape={() => {
            // Escape closes the innermost editor first; the panel (and the
            // staged draft) stays until a second Escape.
            if (closeNewEpicRef.current) {
              closeNewEpicRef.current();
              return true;
            }
            if (taskSpecEditingRef.current) return true;
            if (linkEditorCardId === card.id) {
              setLinkEditorCardId(null);
              return true;
            }
            return false;
          }}
        >
          <div className="border-b border-border/60 px-4 py-4">
            {cardHeading}
          </div>
          <div
            className={cn(
              "border-t border-border/60",
              // Keep a deep-linked comment/file clear of the panel edge after
              // the lazy composer settles.
              (focusCommentId !== undefined ||
                focusAttachmentId !== undefined) &&
                "pb-24",
            )}
          >
            {cardDetails}
          </div>
        </WorkspacePanel>
      ) : (
        <Dialog
          open={open}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              closeNewEpicRef.current?.();
              setLinkEditorCardId(null);
              setLabelPickerOpen(false);
              setDeleteConfirm(false);
            }
            onOpenChange(nextOpen);
          }}
        >
          <DialogContent
            className="card-details-dialog h-[calc(100dvh-2rem)] w-[calc(100vw-1.5rem)] gap-0 overflow-hidden sm:max-w-5xl"
            data-workspace-avoid-toast=""
            hideClose
            onEscapeKeyDown={(event) => {
              if (
                event.target instanceof HTMLInputElement &&
                event.target.hasAttribute("data-checklist-editor")
              ) {
                event.preventDefault();
                return;
              }
              // The inline task-spec editor owns Escape: keep the dialog and
              // its staged draft open. Radix runs this on document capture, so
              // a bubble-phase stopPropagation in the form would be too late.
              if (closeNewEpicRef.current) {
                event.preventDefault();
                closeNewEpicRef.current();
                return;
              }
              if (taskSpecEditingRef.current) {
                event.preventDefault();
                return;
              }
              // The inline link editor closes first; the card stays open.
              if (linkEditorCardId === card.id) {
                event.preventDefault();
                setLinkEditorCardId(null);
              }
            }}
            onCloseAutoFocus={(event) => {
              // Return the keyboard position to the card that opened the dialog
              // (U-04). Radix only remembers a `DialogTrigger`; a card opened
              // from the board has none, so its default restore lands on
              // <body>. The normal board close goes through `cardId = null`
              // (see the effect above); this hook covers a close that keeps the
              // dialog mounted. Never guess a fallback here: on unmount the
              // board may already belong to the next screen.
              const opener = openerRef.current;
              if (opener?.isConnected !== true) return;
              event.preventDefault();
              opener.focus();
            }}
          >
            <DialogHeader className="shrink-0 pr-0 text-left">
              <DialogTitle className="sr-only">
                {t("card.detailsTitle")}
              </DialogTitle>
              <DialogDescription className="sr-only">
                {t("card.detailsSubtitle")}
              </DialogDescription>
              <div className="flex items-center justify-between gap-2">
                <div
                  data-testid="card-issue-key-row"
                  className="flex min-w-0 items-center gap-1 text-ui-title font-bold tracking-[-0.02em]"
                >
                  {card.issueKey ? (
                    <span
                      data-testid="card-issue-key"
                      className="min-w-0 wrap-anywhere"
                    >
                      {card.issueKey}
                    </span>
                  ) : null}
                  {copyLink}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {cardActionsMenu}
                  <DialogClose asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-8 text-muted-foreground max-lg:size-11"
                      aria-label={t("common.close")}
                      data-testid="dialog-close"
                    >
                      <X aria-hidden />
                    </Button>
                  </DialogClose>
                </div>
              </div>
              {cardHeading}
            </DialogHeader>
            <div
              className={cn(
                "-mx-6 mt-4 min-h-0 flex-1 overflow-y-auto border-t border-border/60",
                // A deep-linked comment/file sits at the scroll tail; reserving
                // room below it lets the initial reveal keep the row clear of
                // the dialog edge after the lazy composer settles.
                (focusCommentId !== undefined ||
                  focusAttachmentId !== undefined) &&
                  "pb-24",
              )}
            >
              {cardDetails}
            </div>
          </DialogContent>
        </Dialog>
      )}
      <ConfirmDialog
        open={taskSpecLeave !== null}
        title={t("card.taskSpec.discardTitle")}
        description={t("card.taskSpec.discardDescription")}
        confirmLabel={t("card.taskSpec.discard")}
        destructive
        onConfirm={() => taskSpecLeave?.proceed()}
        onOpenChange={(open) => {
          if (open) return;
          taskSpecLeave?.cancel();
          setTaskSpecLeave(null);
        }}
        onClosed={() => {
          contentRef.current
            ?.querySelector<HTMLTextAreaElement>(
              '[data-testid="card-task-spec-criteria-input"]',
            )
            ?.focus({ preventScroll: true });
        }}
      />
      {/* Short destructive confirm, shared by the dialog and panel surfaces. */}
      <ConfirmDialog
        open={deleteConfirm && !readOnly}
        onOpenChange={setDeleteConfirm}
        title={
          card.archivedAt ? t("card.deleteForeverTitle") : t("card.deleteTitle")
        }
        description={
          card.archivedAt
            ? t("card.deleteForeverDescription", { title: card.title })
            : t("card.deleteDescription", { title: card.title })
        }
        confirmLabel={t("card.deleteConfirm")}
        destructive
        onConfirm={handleDelete}
        onClosed={() => duplicateAction.current?.focus({ preventScroll: true })}
      />
      {/* The header is inert behind this mandatory card dialog, so the
          archived notice provides the real entry to the viewed board's
          archive. */}
      <ArchiveDialog
        open={archiveOpen}
        onOpenChange={setArchiveOpen}
        boardId={board.id}
        cardSurface={surface}
      />
    </>
  );
}

/**
 * Lite prioritizes the human-readable key. Keep internal links in the menu.
 */
function CopyCardLinkButton({
  url,
  issueKey,
}: {
  url: string;
  issueKey?: string;
}) {
  const { t } = useI18n();
  const code = localTransport ? issueKey : undefined;
  const action = code
    ? t("desktop.copyKey")
    : t(localTransport ? "desktop.copyInternalLink" : "card.copyLink");
  const success = t(code ? "desktop.keyCopied" : "card.linkCopied");
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  const handleCopy = async () => {
    // The embedded browser denies the async Clipboard API; `copyText` falls
    // back to a hidden textarea + execCommand and returns a boolean instead
    // of throwing, so one action shows exactly one toast.
    const ok = await copyText(code || url);
    if (!ok) {
      toast.error(t(code ? "desktop.keyCopyError" : "card.linkCopyError"));
      return;
    }
    setCopied(true);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => setCopied(false), 2000);
    toast.success(success);
  };

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7 shrink-0 text-muted-foreground no-hover:-my-2 no-hover:size-11"
          aria-label={copied ? success : action}
          data-testid="card-copy-link"
          onClick={() => void handleCopy()}
        >
          {copied ? (
            <Check
              aria-hidden
              className="card-copy-success size-4 text-primary"
            />
          ) : (
            <Copy aria-hidden />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{copied ? success : action}</TooltipContent>
    </Tooltip>
  );
}
