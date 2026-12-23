import { FolderInput, Download, FileJson } from "lucide-react";
import { useRef, useState } from "react";
import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useI18n } from "@/i18n";
import { useBoardActions } from "@/store/BoardContext";
import {
  download,
  selectedFile,
  submit,
  TransferError,
  type Submission,
} from "./documents";

const copy = {
  en: {
    title: "Board files",
    intro:
      "Create a separate board from a file. Your existing boards stay in place.",
    local: "Download a local copy",
    json: "Download JSON",
    hint: "A .janosik copy includes attachments and current comments. JSON contains the board only. Both omit history, keys and active approvals.",
    input: "One board in .janosik or .json format",
    load: "Import as a new board",
    saving: "Preparing board…",
    retry: "Try again",
    busy: "Wait for pending changes to finish and try again.",
    large: "The size limit is 12 MiB for JSON and 512 MiB for local copies.",
    invalid: "Check that the file is intact and contains one Janosik board.",
    unavailable: "The local service did not confirm the operation. Try again.",
    refresh: "The board was saved. Reopen Janosik to refresh the list.",
    disk: (free: number, needed: number) =>
      "Only " +
      free +
      " MiB available. This operation needs " +
      needed +
      " MiB.",
  },
  ru: {
    title: "Файлы доски",
    intro:
      "Создайте отдельную доску из файла. Существующие доски останутся на месте.",
    local: "Скачать локальную копию",
    json: "Скачать JSON",
    hint: "Копия .janosik включает вложения и текущие комментарии. В JSON сохраняется только доска. Оба формата исключают историю, ключи и незавершённые согласования.",
    input: "Одна доска в формате .janosik или .json",
    load: "Импортировать как новую доску",
    saving: "Подготовка доски…",
    retry: "Повторить",
    busy: "Дождитесь сохранения изменений и повторите попытку.",
    large: "Размер JSON ограничен 12 МиБ, локальной копии — 512 МиБ.",
    invalid: "Проверьте, что файл не повреждён и содержит одну доску Janosik.",
    unavailable: "Локальный сервис не подтвердил операцию. Повторите попытку.",
    refresh: "Доска сохранена. Откройте Janosik заново, чтобы обновить список.",
    disk: (free: number, needed: number) =>
      "Свободно " + free + " МиБ. Для операции нужно " + needed + " МиБ.",
  },
};

interface Props {
  boardId?: string;
  onImported: (boardId: string) => void;
}

export function BoardTransfer({ boardId, onImported }: Props) {
  const { lang } = useI18n();
  const text = copy[lang.startsWith("ru") ? "ru" : "en"];
  const { refreshBoards } = useBoardActions();
  const toast = useToast();
  const trigger = useRef<HTMLButtonElement>(null);
  const [dialog, setDialog] = useState(false);
  const [selected, setSelected] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const draft = useRef<{ identity: File; request: Submission } | undefined>(
    undefined,
  );

  function message(error: unknown) {
    if (!(error instanceof TransferError)) return text.unavailable;
    if (error.code === "disk")
      return text.disk(
        Math.floor((error.available ?? 0) / 1048576),
        Math.ceil((error.required ?? 0) / 1048576),
      );
    return text[error.code];
  }

  function show(next: typeof dialog) {
    if (busy) return;
    setError("");
    setSelected(undefined);
    draft.current = undefined;
    setDialog(next);
  }

  async function open(id: string) {
    setDialog(false);
    draft.current = undefined;
    // Once the writer has committed, refresh failure must not invite the
    // user to submit the same file under a different idempotency key.
    try {
      await refreshBoards();
      onImported(id);
    } catch {
      toast.error(text.refresh);
    }
  }

  async function run(kind: "archive" | "json" | "import") {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      if (kind === "import" && selected) {
        if (draft.current?.identity !== selected)
          draft.current = {
            identity: selected,
            request: await selectedFile(selected),
          };
        await open(await submit(draft.current.request));
      } else if (boardId) {
        await download(boardId, kind === "archive");
      }
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        type="button"
        ref={trigger}
        aria-haspopup="dialog"
        aria-expanded={dialog}
        onClick={() => show(true)}
        size="icon"
        variant="ghost"
        className="size-8"
        title={text.title}
        aria-label={text.title}
        data-testid="desktop-transfer"
      >
        <FolderInput aria-hidden size={16} />
      </Button>
      <WorkspaceDialog
        open={dialog}
        onOpenChange={show}
        title={text.title}
        description={text.intro}
        icon={FolderInput}
        testId="desktop-transfer-panel"
        returnFocusRef={trigger}
        contentClassName="grid min-w-0 gap-4"
        onBeforeLeave={busy ? (decision) => decision.cancel() : undefined}
      >
        <fieldset disabled={busy} className="grid min-w-0 gap-4">
          <label className="grid min-w-0 gap-2 text-sm font-medium">
            {text.input}
            <input
              type="file"
              accept=".json,.janosik"
              className="w-full min-w-0 truncate text-sm font-normal file:mr-2 file:rounded-md file:border file:bg-muted file:px-3 file:py-1.5 file:text-foreground"
              onChange={(event) => {
                setSelected(event.target.files?.[0]);
                setError("");
                draft.current = undefined;
              }}
            />
          </label>
          <Button
            type="button"
            disabled={!selected}
            onClick={() => void run("import")}
          >
            {error && selected ? text.retry : text.load}
          </Button>
          {boardId && (
            <div className="grid gap-2 border-t pt-4">
              <Button
                type="button"
                variant="outline"
                className="justify-start"
                onClick={() => void run("archive")}
              >
                <Download aria-hidden />
                {text.local}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="justify-start"
                onClick={() => void run("json")}
              >
                <FileJson aria-hidden />
                {text.json}
              </Button>
            </div>
          )}
          <p className="text-sm text-muted-foreground">{text.hint}</p>
        </fieldset>
        {busy && (
          <p role="status" className="text-sm">
            {text.saving}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </WorkspaceDialog>
    </>
  );
}
