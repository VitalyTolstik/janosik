import { ButtonWithTooltip, type MDXEditorMethods } from "@mdxeditor/editor";
import {
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link } from "lucide-react";
import { cardIssueKeyNumber, formatEpicIssueKey } from "@janosik/shared";

import { api, isApiEnabled } from "@/api/client";
import { CardReference } from "@/components/board/CardReference";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { routes } from "@/routes";
import { useOptionalBoardState } from "@/store/BoardContext";
import { appShareUrl } from "@/utils/app-path";
import { namedCardLink } from "@/utils/card-nav";
import { privateMarkdownLink } from "@/utils/clipboard";
import { sanitizeMarkdownForImport } from "@/utils/sanitizeMarkdown";

import { JanosikLinkEditorContext } from "./janosik-link-context";

interface LinkTarget {
  kind: "card" | "epic";
  boardId: string;
  boardTitle: string;
  id: string;
  title: string;
  issueKey?: string;
  issueNumber?: number;
}

const LINK_RESULTS_PAGE_SIZE = 12;

const targetId = (target: LinkTarget) =>
  JSON.stringify([target.kind, target.boardId, target.id]);

export function JanosikLinkToolbar() {
  const editor = useContext(JanosikLinkEditorContext);
  const workspace = useOptionalBoardState();
  if (!editor || !workspace?.board) return null;
  return <JanosikLinkPicker editor={editor} workspace={workspace} />;
}

function JanosikLinkPicker({
  editor,
  workspace,
}: {
  editor: RefObject<MDXEditorMethods | null>;
  workspace: NonNullable<ReturnType<typeof useOptionalBoardState>>;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(LINK_RESULTS_PAGE_SIZE);
  const [remote, setRemote] = useState<{
    query: string;
    targets: LinkTarget[];
  }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const insert = useRef<string | null>(null);
  const resultScroll = useRef<HTMLDivElement>(null);
  const focusResultAt = useRef<number | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const selectionBeforeOpen = useRef<{
    editable: HTMLElement;
    range: Range;
    backward: boolean;
  } | null>(null);
  const needle = query.trim().toLowerCase();
  const activeBoardId = workspace.board?.id;

  useEffect(() => {
    if (!isApiEnabled() || !open || !needle) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      const currentBoardMatches = activeBoardId
        ? api.searchBoardCards(activeBoardId, needle).then((result) =>
            result.matches.flatMap((match): LinkTarget[] =>
              match.cardTitle === undefined
                ? []
                : [
                    {
                      kind: "card",
                      id: match.cardId,
                      title: match.cardTitle,
                      issueKey: match.issueKey,
                      boardId: activeBoardId,
                      boardTitle: "",
                    },
                  ],
            ),
          )
        : Promise.resolve([]);
      void Promise.allSettled([
        currentBoardMatches,
        cardIssueKeyNumber(needle.toUpperCase()) === null
          ? Promise.resolve({ matches: [], epicKeyMatches: [] })
          : api.searchWorkspaceMatches(needle),
      ]).then(([board, global]) => {
        if (cancelled) return;
        const targets = board.status === "fulfilled" ? board.value : [];
        if (global.status === "fulfilled") {
          for (const match of global.value.matches) {
            if (match.matchIn !== "issueKey") continue;
            targets.push({
              kind: "card",
              id: match.cardId,
              title: match.cardTitle,
              boardId: match.boardId,
              boardTitle: match.boardTitle,
              issueKey: match.issueKey,
            });
          }
          for (const match of global.value.epicKeyMatches ?? []) {
            targets.push({
              kind: "epic",
              id: match.id,
              title: match.title,
              boardId: match.boardId,
              boardTitle: match.boardTitle,
              issueKey: formatEpicIssueKey(match.issueNumber),
              issueNumber: match.issueNumber,
            });
          }
        }
        setRemote({ query: needle, targets });
      });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeBoardId, needle, open]);

  useLayoutEffect(() => {
    const index = focusResultAt.current;
    if (index === null) return;
    focusResultAt.current = null;
    resultScroll.current
      ?.querySelectorAll<HTMLButtonElement>("li button")
      .item(index)
      ?.focus();
  }, [limit]);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) {
      request.current += 1;
      setQuery("");
      setLimit(LINK_RESULTS_PAGE_SIZE);
      setRemote(undefined);
      setFailed(false);
      setBusy(false);
    }
  };

  const select = async (target: LinkTarget) => {
    const attempt = ++request.current;
    setBusy(true);
    setFailed(false);
    try {
      let markdown: string;
      if (target.kind === "card") {
        const card = isApiEnabled()
          ? (await api.getBoardCardDetail(target.boardId, target.id)).card
          : { id: target.id, title: target.title, issueKey: target.issueKey };
        markdown = namedCardLink(target.boardId, card);
      } else {
        const epic = isApiEnabled()
          ? (await api.getBoardEpicDetail(target.boardId, target.id)).epic
          : {
              id: target.id,
              title: target.title,
              issueNumber: target.issueNumber,
            };
        const key =
          epic.issueNumber === undefined
            ? undefined
            : formatEpicIssueKey(epic.issueNumber);
        markdown = privateMarkdownLink(
          [key, epic.title].filter(Boolean).join(" · "),
          appShareUrl(routes.epic(target.boardId, epic.id, epic.issueNumber)),
        );
      }
      if (request.current !== attempt) return;
      insert.current = markdown;
      changeOpen(false);
    } catch {
      if (request.current === attempt) {
        setBusy(false);
        setFailed(true);
      }
    }
  };

  const targets = new Map<string, LinkTarget>();
  if (open && needle) {
    for (const board of workspace.boards) {
      const boardMatches = board.title.toLowerCase().includes(needle);
      for (const card of Object.values(board.cards)) {
        const { id, title, issueKey } = card;
        if (
          !boardMatches &&
          issueKey?.toLowerCase() !== needle &&
          !title.toLowerCase().includes(needle)
        )
          continue;
        const target = {
          kind: "card",
          boardId: board.id,
          boardTitle: board.title,
          id,
          title,
          issueKey,
        } as const;
        targets.set(targetId(target), target);
      }
      for (const epic of Object.values(board.epics ?? {})) {
        const { id, title, issueNumber } = epic;
        const issueKey =
          issueNumber === undefined
            ? undefined
            : formatEpicIssueKey(issueNumber);
        if (
          !boardMatches &&
          issueKey?.toLowerCase() !== needle &&
          !title.toLowerCase().includes(needle)
        )
          continue;
        const target = {
          kind: "epic",
          boardId: board.id,
          boardTitle: board.title,
          id,
          title,
          issueKey,
          issueNumber,
        } as const;
        targets.set(targetId(target), target);
      }
    }
    if (remote?.query === needle) {
      for (const target of remote.targets) {
        const key = targetId(target);
        targets.set(key, {
          ...target,
          boardTitle:
            target.boardTitle ||
            targets.get(key)?.boardTitle ||
            workspace.board?.title ||
            "",
        });
      }
    }
  }
  const exact = (target: LinkTarget) =>
    target.issueKey?.toLowerCase() === needle;
  const results = [...targets.values()]
    .sort((a, b) => Number(exact(b)) - Number(exact(a)))
    .slice(0, limit);

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <ButtonWithTooltip
          title={t("editor.janosikLink.insert")}
          aria-label={t("editor.janosikLink.insert")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={({ currentTarget }) => {
            opener.current = currentTarget;
            selectionBeforeOpen.current = null;
            const editable = document.activeElement;
            const selection = document.getSelection();
            if (
              editable instanceof HTMLElement &&
              editable.isContentEditable &&
              currentTarget.closest(".janosik-mdx")?.contains(editable) &&
              selection?.anchorNode &&
              selection.focusNode &&
              editable.contains(selection.anchorNode) &&
              editable.contains(selection.focusNode) &&
              selection.rangeCount > 0
            ) {
              const range = selection.getRangeAt(0).cloneRange();
              selectionBeforeOpen.current = {
                editable,
                range,
                backward:
                  selection.anchorNode !== range.startContainer ||
                  selection.anchorOffset !== range.startOffset,
              };
            }
          }}
        >
          <Link className="size-4" aria-hidden />
        </ButtonWithTooltip>
      </DialogTrigger>
      <DialogContent
        aria-describedby={undefined}
        className="w-[calc(100vw-1.5rem)] max-w-md gap-3"
        onKeyDown={(event) => event.stopPropagation()}
        onCloseAutoFocus={(event) => {
          const markdown = insert.current;
          insert.current = null;
          const previous = selectionBeforeOpen.current;
          selectionBeforeOpen.current = null;
          const trigger = opener.current;
          opener.current = null;
          if (markdown === null) {
            if (
              previous?.editable.isConnected &&
              previous.editable.contains(previous.range.commonAncestorContainer)
            ) {
              event.preventDefault();
              const { editable, range, backward } = previous;
              editable.focus({ preventScroll: true });
              document
                .getSelection()
                ?.setBaseAndExtent(
                  backward ? range.endContainer : range.startContainer,
                  backward ? range.endOffset : range.startOffset,
                  backward ? range.startContainer : range.endContainer,
                  backward ? range.startOffset : range.endOffset,
                );
            } else if (trigger?.isConnected) {
              event.preventDefault();
              trigger.focus({ preventScroll: true });
            }
            return;
          }
          const methods = editor.current;
          if (!methods) return;
          event.preventDefault();
          methods.focus(
            () => methods.insertMarkdown(sanitizeMarkdownForImport(markdown)),
            { defaultSelection: "rootEnd", preventScroll: true },
          );
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("editor.janosikLink.insert")}</DialogTitle>
        </DialogHeader>
        <Input
          type="search"
          aria-label={t("editor.janosikLink.search")}
          placeholder={t("editor.janosikLink.search")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setLimit(LINK_RESULTS_PAGE_SIZE);
            if (resultScroll.current) resultScroll.current.scrollTop = 0;
          }}
        />
        {failed && (
          <p role="alert" className="px-2 text-ui-label text-destructive">
            {t("editor.janosikLink.unavailable")}
          </p>
        )}
        {results.length > 0 ? (
          <div ref={resultScroll} className="max-h-56 overflow-y-auto">
            <ul>
              {results.map((target) => (
                <li key={targetId(target)}>
                  <button
                    type="button"
                    disabled={busy}
                    className="block min-h-11 w-full rounded-md px-2 py-1 text-left hover:bg-accent focus-visible:bg-accent"
                    onClick={() => void select(target)}
                  >
                    <CardReference
                      title={target.title}
                      issueKey={target.issueKey}
                    />
                    <span className="block truncate text-ui-micro text-muted-foreground">
                      {target.boardTitle}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {targets.size > results.length ? (
              <button
                type="button"
                className="min-h-11 w-full rounded-md px-2 text-left text-ui-label font-medium text-primary hover:bg-accent focus-visible:bg-accent"
                onClick={() => {
                  focusResultAt.current = results.length;
                  setLimit(limit + LINK_RESULTS_PAGE_SIZE);
                }}
              >
                {t("common.showMore")}
              </button>
            ) : null}
          </div>
        ) : (
          needle && (
            <p
              role="status"
              className="px-2 py-1 text-ui-label text-muted-foreground"
            >
              {isApiEnabled() && remote?.query !== needle
                ? t("common.loading")
                : t("editor.janosikLink.empty")}
            </p>
          )
        )}
      </DialogContent>
    </Dialog>
  );
}
