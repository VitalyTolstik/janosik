import { useState, type FormEvent } from "react";
import { Search } from "lucide-react";
import {
  JOURNAL_ENTITY_KINDS,
  supportRequestId,
  type JournalEntityKind,
} from "@janosik/shared";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { useAdminT } from "./admin-i18n";
import { entityName, labels } from "./journal-catalog";
import {
  controlClass,
  validJournalIdentifier,
  DEFAULT_CRITERIA,
  type JournalCriteria,
} from "./journal-read";
import { Panel } from "./ui";

export function JournalSearch({
  criteria,
  busy,
  onSearch,
}: {
  criteria: JournalCriteria;
  busy: boolean;
  onSearch: (criteria: JournalCriteria) => void;
}) {
  const t = useAdminT();
  const { lang } = useI18n();
  const [mode, setMode] = useState<
    JournalEntityKind | "requestId" | "commandId" | "runId"
  >(criteria.object?.kind ?? criteria.match ?? "requestId");
  const [draft, setDraft] = useState(criteria.object?.value ?? criteria.code);
  const [board, setBoard] = useState(criteria.object?.boardId ?? "");
  const [invalid, setInvalid] = useState(false);
  const kind = JOURNAL_ENTITY_KINDS.find((value) => value === mode);
  const keyed = kind === "card" || kind === "epic";
  const scoped =
    keyed || (kind && ["user", "token", "session", "admin"].includes(kind));
  const label =
    mode === "requestId"
      ? t("admin.journal.supportCode")
      : mode === "commandId"
        ? t("admin.journal.id.command")
        : mode === "runId"
          ? t("admin.journal.id.run")
          : labels(keyed ? "keyOrId" : "entityId", lang);
  function submit(event: FormEvent) {
    event.preventDefault();
    const value = draft.trim();
    const boardId = scoped ? board.trim() || undefined : undefined;
    if (busy || !value) return;
    if (mode === "requestId" || mode === "commandId" || mode === "runId") {
      if (!supportRequestId(value)) return setInvalid(true);
      onSearch({
        code: value,
        filters: criteria.object ? DEFAULT_CRITERIA.filters : criteria.filters,
        match: mode === "requestId" ? undefined : mode,
      });
    } else {
      const id = keyed && value.startsWith("id:") ? value.slice(3) : value;
      const valid =
        mode === "request" || mode === "command"
          ? supportRequestId(value)
          : validJournalIdentifier(id);
      if (!valid || (boardId && !validJournalIdentifier(boardId)))
        return setInvalid(true);
      onSearch({
        code: "",
        filters: { ...DEFAULT_CRITERIA.filters, period: "" },
        object: { kind: mode, value, boardId },
      });
    }
  }
  return (
    <Panel className="p-3 sm:p-4">
      <form
        noValidate
        className="flex flex-wrap items-end gap-2"
        onSubmit={submit}
        onChange={() => setInvalid(false)}
      >
        <label className="min-w-0 flex-[1_1_17rem] text-ui-label font-medium">
          {labels("searchBy", lang)}
          <select
            className={controlClass}
            value={mode}
            onChange={(event) => setMode(event.target.value as typeof mode)}
          >
            <option value="requestId">
              {t("admin.journal.supportCode")} · {t("admin.journal.id.request")}
            </option>
            <option value="commandId">{t("admin.journal.id.command")}</option>
            <option value="runId">{t("admin.journal.id.run")}</option>
            <optgroup label={labels("history", lang)}>
              {JOURNAL_ENTITY_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {entityName(kind, lang)}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        <label className="min-w-0 flex-[2_1_15rem] text-ui-label font-medium">
          {label}
          <input
            id="journal-support-code"
            className={cn(controlClass, "font-mono placeholder:font-sans")}
            value={draft}
            maxLength={256}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder={
              keyed
                ? mode === "card"
                  ? "JC-129"
                  : "EP-8"
                : mode === "requestId"
                  ? t("admin.journal.pasteCode")
                  : undefined
            }
            aria-describedby="journal-search-hint"
            aria-invalid={invalid || undefined}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        {scoped && (
          <label className="min-w-0 flex-[2_1_14rem] text-ui-label font-medium">
            {labels("optionalBoard", lang)}
            <input
              className={controlClass}
              autoComplete="off"
              spellCheck={false}
              maxLength={256}
              value={board}
              onChange={(event) => setBoard(event.target.value)}
            />
          </label>
        )}
        <Button
          className="h-10 grow sm:grow-0"
          type="submit"
          disabled={busy || !draft.trim()}
        >
          <Search aria-hidden />
          {t("admin.journal.search")}
        </Button>
        <p
          id="journal-search-hint"
          role={invalid ? "alert" : undefined}
          className={cn(
            "basis-full text-ui-meta",
            invalid ? "text-(--agent-tone-danger)" : "text-muted-foreground",
          )}
        >
          {invalid
            ? kind
              ? labels("invalidEntity", lang)
              : t("admin.journal.invalid")
            : kind
              ? labels(
                  keyed
                    ? mode === "card"
                      ? "cardHint"
                      : "epicHint"
                    : "historyHint",
                  lang,
                )
              : t("admin.journal.exactHint")}
        </p>
      </form>
    </Panel>
  );
}
