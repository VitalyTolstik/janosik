import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  API_TOKEN_NAME_MAX,
  API_TOKEN_RATE_MAX,
  API_TOKEN_RATE_MIN,
  SCOPE_PRESETS,
  type BoardSummary,
  type ScopePreset,
} from "@janosik/shared";
import { ChevronDown } from "lucide-react";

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
import { QuotaRefusalMessage } from "@/extensions/QuotaRefusalMessage";
import { useQuotaMessage } from "@/extensions/use-quota-message";
import { useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n/i18n";
import { TokenReveal } from "./TokenReveal";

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
  const quotaMessage = useQuotaMessage();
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
  const [reveal, setReveal] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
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

  useEffect(() => {
    if (refusal !== null && document.activeElement === document.body)
      submitButton.current?.focus();
  }, [refusal]);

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
    setRefusal(null);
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
      setReveal(created.token);
    } catch (error) {
      const message = quotaMessage(error);
      if (message) setRefusal(message);
      else toast.error(t("account.tokens.createError"));
    } finally {
      setCreating(false);
    }
  };

  if (reveal !== null) {
    return <TokenReveal token={reveal} onDone={onDone} />;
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
        {refusal && <QuotaRefusalMessage message={refusal} />}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={onDone}>
            {t("common.cancel")}
          </Button>
          <Button
            ref={submitButton}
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
