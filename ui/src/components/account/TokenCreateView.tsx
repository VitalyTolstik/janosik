import { useEffect, useState, type FormEvent } from "react";
import {
  API_TOKEN_NAME_MAX,
  API_TOKEN_RATE_MAX,
  API_TOKEN_RATE_MIN,
  SCOPE_PRESETS,
  type BoardSummary,
  type CreateUserTokenResponse,
  type ScopePreset,
} from "@janosik/shared";
import { Check, ChevronDown, Copy } from "lucide-react";

import { api } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { NumberStepper } from "@/components/ui/number-stepper";
import { SelectField } from "@/components/ui/select-field";
import { useToast } from "@/components/Toast";
import { useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n/i18n";

/** TASK-166 preset labels; the preset never raises the board role. */
const SCOPE_PRESET_LABELS: Record<ScopePreset, MessageKey> = {
  observer: "account.tokens.presetObserver",
  worker: "account.tokens.presetWorker",
  reviewer: "account.tokens.presetReviewer",
  admin: "account.tokens.presetAdmin",
};

type ExpiryPreset = "never" | "30" | "90" | "365";

const EXPIRY_PRESETS: { id: ExpiryPreset; labelKey: MessageKey }[] = [
  { id: "never", labelKey: "account.tokens.expiryNever" },
  { id: "30", labelKey: "account.tokens.expiry30" },
  { id: "90", labelKey: "account.tokens.expiry90" },
  { id: "365", labelKey: "account.tokens.expiry365" },
];

/**
 * The `expiresAt` to send. "Never" is an explicit `null`: the server gives a
 * token created *without* the field a 90-day default.
 */
function expiryIso(preset: ExpiryPreset): string | null {
  if (preset === "never") return null;
  const days = Number(preset);
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Nested create form for a personal API key (RP-08). Replaces the section
 * content instead of a centered dialog; the one-time plaintext keeps the
 * security-by-design rules — shown once here, never listed again.
 */
export function TokenCreateView({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const [name, setName] = useState("");
  const [preset, setPreset] = useState<ExpiryPreset>("never");
  // Scopes (TASK-157): board, read-only and a per-token rate limit.
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [boardId, setBoardId] = useState("");
  const [scopePreset, setScopePreset] = useState<ScopePreset>("worker");
  const [trustedCi, setTrustedCi] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [rateLimit, setRateLimit] = useState("");
  const [rateError, setRateError] = useState(false);
  const [creating, setCreating] = useState(false);
  const [reveal, setReveal] = useState<CreateUserTokenResponse | null>(null);
  const [copied, setCopied] = useState(false);
  // `trustedCi` is meaningless for an observer/read-only key: scope is checked
  // before the destructive gate, so it cannot raise the preset.
  const trustedCiDisabled = readOnly || scopePreset === "observer";

  // The board-scope picker needs the caller's boards; a failure just leaves
  // "All boards".
  useEffect(() => {
    let alive = true;
    void api
      .listBoards()
      .then((rows) => {
        if (alive) setBoards(rows);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const changeScopePreset = (value: ScopePreset) => {
    setScopePreset(value);
    if (value === "observer") setTrustedCi(false);
  };

  const changeReadOnly = (value: boolean) => {
    setReadOnly(value);
    if (value) setTrustedCi(false);
  };

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() === "" || creating) return;
    const rate = rateLimit.trim() === "" ? null : Number(rateLimit);
    if (
      rate !== null &&
      (!Number.isInteger(rate) ||
        rate < API_TOKEN_RATE_MIN ||
        rate > API_TOKEN_RATE_MAX)
    ) {
      setRateError(true);
      return;
    }
    setRateError(false);
    setCreating(true);
    try {
      const created = await api.createToken({
        name: name.trim(),
        expiresAt: expiryIso(preset),
        boardId: boardId === "" ? null : boardId,
        scopePreset,
        trustedCi,
        readOnly,
        rateLimitPerMinute:
          rate !== null && Number.isInteger(rate) ? rate : null,
      });
      setReveal(created);
    } catch {
      toast.error(t("account.tokens.createError"));
    } finally {
      setCreating(false);
    }
  };

  const copyToken = async (token: string) => {
    try {
      await navigator.clipboard.writeText(token);
    } catch {
      if (!copyFallback(token)) {
        toast.error(t("account.tokens.copyFailed"));
        return;
      }
    }
    setCopied(true);
    toast.success(t("account.tokens.copied"));
  };

  if (reveal !== null) {
    return (
      <section className="space-y-4" data-testid="token-create-view">
        <header className="space-y-1">
          <h3 className="text-ui-heading font-semibold">
            {t("account.tokens.revealTitle")}
          </h3>
          <p className="text-ui-body text-muted-foreground">
            {t("account.tokens.revealWarning")}
          </p>
        </header>
        <div className="flex items-start gap-2 rounded-md border bg-muted/40 p-3">
          <code
            data-testid="token-reveal"
            className="min-w-0 flex-1 break-all font-mono text-ui-meta text-foreground"
          >
            {reveal.token}
          </code>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            data-testid="token-copy"
            aria-label={t("account.tokens.copy")}
            onClick={() => void copyToken(reveal.token)}
          >
            {copied ? (
              <Check className="h-4 w-4 text-success" aria-hidden />
            ) : (
              <Copy className="h-4 w-4" aria-hidden />
            )}
          </Button>
        </div>
        <div className="flex justify-end">
          <Button type="button" data-testid="token-done" onClick={onDone}>
            {t("account.tokens.done")}
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section className="space-y-4" data-testid="token-create-view">
      <header className="space-y-1">
        <h3 className="text-ui-heading font-semibold">
          {t("account.tokens.createTitle")}
        </h3>
        <p className="text-ui-body text-muted-foreground">
          {t("account.tokens.createDescription")}
        </p>
      </header>
      <form noValidate onSubmit={handleCreate} className="space-y-4">
        <div className="space-y-1.5">
          <label
            htmlFor="token-name"
            className="text-ui-label font-medium text-muted-foreground"
          >
            {t("account.tokens.nameLabel")}
          </label>
          <Input
            id="token-name"
            data-testid="token-name"
            value={name}
            maxLength={API_TOKEN_NAME_MAX}
            placeholder={t("account.tokens.namePlaceholder")}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <span className="text-ui-label font-medium text-muted-foreground">
            {t("account.tokens.expiryLabel")}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="token-expiry"
                className="w-full justify-between font-normal max-lg:min-h-11"
              >
                {t(EXPIRY_PRESETS.find((item) => item.id === preset)!.labelKey)}
                <ChevronDown
                  className="h-3.5 w-3.5 text-muted-foreground"
                  aria-hidden
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuRadioGroup
                value={preset}
                onValueChange={(value) => setPreset(value as ExpiryPreset)}
              >
                {EXPIRY_PRESETS.map((item) => (
                  <DropdownMenuRadioItem key={item.id} value={item.id}>
                    {t(item.labelKey)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="space-y-1.5">
          <label
            htmlFor="token-board"
            className="text-ui-label font-medium text-muted-foreground"
          >
            {t("account.tokens.boardLabel")}
          </label>
          {/* The native <select> popup ignores the app theme and shows
              a white sheet with light option text on dark dialogs. The
              shared SelectField keeps the same trigger footprint but
              renders a themed, keyboard-reachable listbox. */}
          <SelectField
            id="token-board"
            value={boardId}
            ariaLabel={t("account.tokens.boardLabel")}
            testId="token-board"
            options={[
              { value: "", label: t("account.tokens.boardAll") },
              ...boards.map((board) => ({
                value: board.id,
                label: board.title,
              })),
            ]}
            onChange={setBoardId}
          />
        </div>
        <div className="space-y-1.5">
          <span
            id="token-create-scope-label"
            className="text-ui-label font-medium text-muted-foreground"
          >
            {t("account.tokens.presetLabel")}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="token-scope-preset"
                aria-labelledby="token-create-scope-label token-create-scope-value"
                className="w-full justify-between font-normal max-lg:min-h-11"
              >
                <span id="token-create-scope-value">
                  {t(SCOPE_PRESET_LABELS[scopePreset])}
                </span>
                <ChevronDown
                  className="h-3.5 w-3.5 text-muted-foreground"
                  aria-hidden
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuRadioGroup
                value={scopePreset}
                onValueChange={(value) =>
                  changeScopePreset(value as ScopePreset)
                }
              >
                {SCOPE_PRESETS.map((item) => (
                  <DropdownMenuRadioItem key={item} value={item}>
                    {t(SCOPE_PRESET_LABELS[item])}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <p className="text-ui-meta text-muted-foreground">
            {t("account.tokens.presetHint")}
          </p>
        </div>
        <div className="flex items-start gap-2">
          <Checkbox
            id="token-trusted-ci"
            data-testid="token-trusted-ci"
            aria-label={t("account.tokens.trustedCiLabel")}
            checked={trustedCi}
            disabled={trustedCiDisabled}
            onCheckedChange={setTrustedCi}
            className="mt-0.5"
          />
          <div className="space-y-0.5">
            <label
              htmlFor="token-trusted-ci"
              className={
                trustedCiDisabled
                  ? "cursor-not-allowed text-ui-body text-muted-foreground"
                  : "cursor-pointer text-ui-body"
              }
            >
              {t("account.tokens.trustedCiLabel")}
            </label>
            <p className="text-ui-meta text-muted-foreground">
              {trustedCiDisabled
                ? t("account.tokens.trustedCiUnavailable")
                : t("account.tokens.trustedCiHint")}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Checkbox
            id="token-read-only"
            data-testid="token-read-only"
            aria-label={t("account.tokens.readOnlyLabel")}
            checked={readOnly}
            onCheckedChange={changeReadOnly}
          />
          <label
            htmlFor="token-read-only"
            className="cursor-pointer text-ui-body"
          >
            {t("account.tokens.readOnlyLabel")}
          </label>
        </div>
        <div className="space-y-1.5">
          <label
            htmlFor="token-rate"
            className="text-ui-label font-medium text-muted-foreground"
          >
            {t("account.tokens.rateLabel")}
          </label>
          <NumberStepper
            id="token-rate"
            testId="token-rate"
            value={rateLimit}
            onChange={(value) => {
              setRateLimit(value);
              setRateError(false);
            }}
            min={API_TOKEN_RATE_MIN}
            max={API_TOKEN_RATE_MAX}
            invalid={rateError && rateLimit !== ""}
            ariaDescribedBy={
              rateError && rateLimit !== "" ? "token-rate-error" : undefined
            }
            placeholder={t("account.tokens.ratePlaceholder")}
            ariaLabel={t("account.tokens.rateLabel")}
            increaseLabel={t("account.tokens.rateIncrease")}
            decreaseLabel={t("account.tokens.rateDecrease")}
          />
          {rateError && rateLimit !== "" && (
            <p
              id="token-rate-error"
              role="alert"
              className="text-ui-body text-danger"
            >
              {t("account.tokens.rateInvalid", {
                min: API_TOKEN_RATE_MIN,
                max: API_TOKEN_RATE_MAX,
              })}
            </p>
          )}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={onDone}>
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            data-testid="token-create-submit"
            disabled={name.trim() === "" || creating}
          >
            {creating ? t("common.creating") : t("account.tokens.create")}
          </Button>
        </div>
      </form>
    </section>
  );
}

/** Clipboard fallback for browsers/contexts without the async API. */
function copyFallback(text: string): boolean {
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand("copy");
    document.body.removeChild(area);
    return copied;
  } catch {
    return false;
  }
}
