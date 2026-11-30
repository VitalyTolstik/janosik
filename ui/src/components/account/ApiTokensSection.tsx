import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  Ban,
  Check,
  ChevronDown,
  CirclePause,
  CirclePlay,
  Copy,
  KeyRound,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import {
  API_TOKEN_NAME_MAX,
  API_TOKEN_RATE_MAX,
  API_TOKEN_RATE_MIN,
  SCOPE_PRESETS,
  type BoardSummary,
  type CreateUserTokenResponse,
  type ScopePreset,
  type UserTokenDto,
} from "@janosik/shared";

import { api } from "@/api/client";
import { ConfirmDialog } from "@/components/board/ConfirmDialog";
import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { NumberStepper } from "@/components/ui/number-stepper";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/Toast";
import { formatDateOnly, useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n/i18n";
import { cn } from "@/lib/utils";
import { TokenEditDialog } from "./TokenEditDialog";

type ExpiryPreset = "never" | "30" | "90" | "365";

const EXPIRY_PRESETS: { id: ExpiryPreset; labelKey: MessageKey }[] = [
  { id: "never", labelKey: "account.tokens.expiryNever" },
  { id: "30", labelKey: "account.tokens.expiry30" },
  { id: "90", labelKey: "account.tokens.expiry90" },
  { id: "365", labelKey: "account.tokens.expiry365" },
];

/** TASK-166 preset labels; the preset never raises the board role. */
const SCOPE_PRESET_LABELS: Record<ScopePreset, MessageKey> = {
  observer: "account.tokens.presetObserver",
  worker: "account.tokens.presetWorker",
  reviewer: "account.tokens.presetReviewer",
  admin: "account.tokens.presetAdmin",
};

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
 * Personal API tokens (TASK-36.1). A token is a real credential: `jnk_…`
 * authenticates the REST API exactly like a session, so the section follows
 * the security-by-design rules — the plaintext is shown once and never
 * listed, only a sha256 lives in the database, and revocation is immediate.
 */
export function ApiTokensSection() {
  const { t, lang } = useI18n();
  const toast = useToast();
  const [tokens, setTokens] = useState<UserTokenDto[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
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
  const [revokeTarget, setRevokeTarget] = useState<UserTokenDto | null>(null);
  // JC-088: a revoked key's record can be removed once it is inert.
  const [deleteTarget, setDeleteTarget] = useState<UserTokenDto | null>(null);
  // TASK-166.15 owner edit: scope/limits of an existing key.
  const [editTarget, setEditTarget] = useState<UserTokenDto | null>(null);
  // TASK-166.3 pause controls: one token or the account-wide "stop all".
  const [pauseTarget, setPauseTarget] = useState<UserTokenDto | null>(null);
  const [stopAllOpen, setStopAllOpen] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  // JC-088 focus handling: the Delete opener disappears with the row, so the
  // section heading (or the restored opener on cancel) receives focus instead.
  const tokensHeadingRef = useRef<HTMLHeadingElement>(null);
  const deleteConfirmedRef = useRef(false);
  const deleteTargetIdRef = useRef<string | null>(null);
  // `trustedCi` is meaningless for an observer/read-only key: scope is checked
  // before the destructive gate, so it cannot raise the preset.
  const trustedCiDisabled = readOnly || scopePreset === "observer";

  const changeScopePreset = (value: ScopePreset) => {
    setScopePreset(value);
    if (value === "observer") setTrustedCi(false);
  };

  const changeReadOnly = (value: boolean) => {
    setReadOnly(value);
    if (value) setTrustedCi(false);
  };

  const load = useCallback(async () => {
    try {
      setTokens(await api.listTokens());
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The board-scope picker needs the caller's boards; load them lazily when
  // the create or edit dialog opens (a failure just leaves "All boards").
  useEffect(() => {
    if (!createOpen && editTarget === null) return;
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
  }, [createOpen, editTarget]);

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
      void load();
    } catch {
      toast.error(t("account.tokens.createError"));
    } finally {
      setCreating(false);
    }
  };

  const closeCreate = (open: boolean) => {
    setCreateOpen(open);
    if (!open) {
      setReveal(null);
      setCopied(false);
      setName("");
      setPreset("never");
      setBoardId("");
      setScopePreset("worker");
      setTrustedCi(false);
      setReadOnly(false);
      setRateLimit("");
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

  const revoke = async () => {
    if (revokeTarget === null) return;
    try {
      await api.revokeToken(revokeTarget.id);
      toast.success(t("account.tokens.revokedToast"));
      void load();
    } catch {
      toast.error(t("account.tokens.revokeError"));
    }
  };

  /**
   * Remove a revoked key from the list (JC-088). The row disappears
   * optimistically, then the server list reconciles. A failure restores the
   * captured row locally even when the follow-up list request also fails, so
   * the UI never hides a row after an unconfirmed delete. History and the
   * `token.deleted` security-audit row stay readable server-side.
   */
  const deleteRevokedToken = async (token: UserTokenDto) => {
    setTokens((current) =>
      current === null
        ? current
        : current.filter((entry) => entry.id !== token.id),
    );
    try {
      await api.deleteTokenRecord(token.id);
      toast.success(t("account.tokens.deletedToast"));
      await load();
    } catch {
      setTokens((current) => {
        if (current === null || current.some((entry) => entry.id === token.id))
          return current;
        return [...current, token].sort(
          (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
        );
      });
      toast.error(t("account.tokens.deleteError"));
      await load();
    }
  };

  const pauseToken = async (token: UserTokenDto, reason: string) => {
    setAgentBusy(true);
    try {
      await api.pauseToken(token.id, reason === "" ? undefined : reason);
      toast.success(t("account.tokens.pausedToast"));
      setPauseTarget(null);
      void load();
    } catch {
      toast.error(t("account.tokens.pauseError"));
    } finally {
      setAgentBusy(false);
    }
  };

  const resumeToken = async (token: UserTokenDto) => {
    setAgentBusy(true);
    try {
      await api.resumeToken(token.id);
      toast.success(t("account.tokens.resumedToast"));
      void load();
    } catch {
      toast.error(t("account.tokens.resumeError"));
    } finally {
      setAgentBusy(false);
    }
  };

  const pauseAll = async (reason: string) => {
    setAgentBusy(true);
    try {
      const result = await api.pauseAllTokens(
        reason === "" ? undefined : reason,
      );
      toast.success(
        t("account.tokens.stopAllDone", { count: result.affected }),
      );
      setStopAllOpen(false);
      void load();
    } catch {
      toast.error(t("account.tokens.stopAllError"));
    } finally {
      setAgentBusy(false);
    }
  };

  const resumeAll = async () => {
    setAgentBusy(true);
    try {
      await api.resumeAllTokens();
      toast.success(t("account.tokens.stopAllResumedToast"));
      void load();
    } catch {
      toast.error(t("account.tokens.stopAllResumeError"));
    } finally {
      setAgentBusy(false);
    }
  };

  const stopAllSource =
    tokens?.find(
      (token) => token.revokedAt === null && token.stopAllPausedAt !== null,
    ) ?? null;
  const hasLiveTokens =
    tokens?.some((token) => token.revokedAt === null) ?? false;

  return (
    <section
      className="space-y-5"
      data-testid="account-tokens"
      aria-busy={tokens === null && !loadError}
    >
      <header className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <h3
            ref={tokensHeadingRef}
            tabIndex={-1}
            data-testid="account-tokens-heading"
            className="flex items-center gap-2 text-ui-heading font-semibold focus:outline-none"
          >
            <KeyRound className="h-4 w-4 text-primary" aria-hidden />
            {t("account.tokens.title")}
          </h3>
          <p className="text-ui-body text-muted-foreground">
            {t("account.tokens.description")}
          </p>
        </div>
        <Button
          size="sm"
          data-testid="token-create"
          className="bg-action-primary hover:bg-[#1d4ed8] max-lg:min-h-11"
          onClick={() => setCreateOpen(true)}
        >
          <Plus className="h-4 w-4" aria-hidden />
          {t("account.tokens.create")}
        </Button>
      </header>

      {loadError ? (
        <p className="text-ui-label text-danger">
          {t("account.tokens.loadError")}
        </p>
      ) : null}

      {tokens !== null && hasLiveTokens ? (
        <div
          data-testid="token-stop-all-panel"
          data-paused={stopAllSource !== null ? "true" : "false"}
          className={cn(
            "flex flex-wrap items-start justify-between gap-3 rounded-lg border p-3",
            stopAllSource !== null
              ? "border-warning/40 bg-warning/10"
              : "bg-muted/20",
          )}
        >
          <div className="min-w-0 space-y-0.5">
            <p className="flex items-center gap-1.5 text-ui-body font-medium">
              <CirclePause
                className={cn(
                  "h-4 w-4",
                  stopAllSource !== null
                    ? "text-warning"
                    : "text-muted-foreground",
                )}
                aria-hidden
              />
              {stopAllSource !== null
                ? t("account.tokens.stopAllActive")
                : t("account.tokens.stopAllTitle")}
            </p>
            <p className="text-ui-meta text-muted-foreground">
              {stopAllSource !== null
                ? stopAllSource.stopAllPausedAt !== null
                  ? t("account.tokens.stopAllSince", {
                      date: formatDateOnly(stopAllSource.stopAllPausedAt, lang),
                    })
                  : t("account.tokens.stopAllActive")
                : t("account.tokens.stopAllHint")}
            </p>
          </div>
          {stopAllSource !== null ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="token-stop-all-resume"
              disabled={agentBusy}
              onClick={() => void resumeAll()}
            >
              <CirclePlay className="h-4 w-4" aria-hidden />
              {t("account.tokens.stopAllResume")}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="token-stop-all"
              onClick={() => setStopAllOpen(true)}
            >
              <CirclePause className="h-4 w-4" aria-hidden />
              {t("account.tokens.stopAll")}
            </Button>
          )}
        </div>
      ) : null}

      {tokens === null && !loadError ? (
        <SkeletonRegion
          label={t("account.tokens.loading")}
          testId="account-tokens-skeleton"
        >
          <div className="space-y-2" aria-hidden="true">
            {Array.from({ length: 3 }, (_, index) => (
              <div
                key={index}
                className="flex h-16 items-center gap-3 rounded-lg border px-3"
              >
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton width={160} height={14} />
                  <Skeleton width={100} height={10} />
                </div>
                <Skeleton width={56} height={20} className="rounded" />
              </div>
            ))}
          </div>
        </SkeletonRegion>
      ) : null}

      {tokens !== null && tokens.length === 0 && !loadError ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed py-8 text-center">
          <KeyRound className="h-6 w-6 text-muted-foreground/60" aria-hidden />
          <p className="text-ui-body text-muted-foreground">
            {t("account.tokens.empty")}
          </p>
        </div>
      ) : null}

      {tokens !== null && tokens.length > 0 ? (
        <ul className="divide-y rounded-lg border" data-testid="token-list">
          {tokens.map((token) => (
            <TokenRow
              key={token.id}
              token={token}
              lang={lang}
              busy={agentBusy}
              onPause={() => setPauseTarget(token)}
              onResume={() => void resumeToken(token)}
              onRevoke={() => setRevokeTarget(token)}
              onDelete={() => {
                deleteTargetIdRef.current = token.id;
                deleteConfirmedRef.current = false;
                setDeleteTarget(token);
              }}
              onEdit={() => setEditTarget(token)}
            />
          ))}
        </ul>
      ) : null}

      <Dialog open={createOpen} onOpenChange={closeCreate}>
        <DialogContent
          className="sm:max-w-md"
          data-testid="token-dialog"
          onEscapeKeyDown={(event) => {
            // The plaintext is shown once. Escape must not discard it before
            // the user has copied it; Done/Cancel remain explicit exits.
            if (reveal !== null) event.preventDefault();
          }}
        >
          {reveal === null ? (
            <form noValidate onSubmit={handleCreate} className="space-y-4">
              <DialogHeader>
                <DialogTitle>{t("account.tokens.createTitle")}</DialogTitle>
                <DialogDescription>
                  {t("account.tokens.createDescription")}
                </DialogDescription>
              </DialogHeader>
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
                      {t(
                        EXPIRY_PRESETS.find((item) => item.id === preset)!
                          .labelKey,
                      )}
                      <ChevronDown
                        className="h-3.5 w-3.5 text-muted-foreground"
                        aria-hidden
                      />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-56">
                    <DropdownMenuRadioGroup
                      value={preset}
                      onValueChange={(value) =>
                        setPreset(value as ExpiryPreset)
                      }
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
                    rateError && rateLimit !== ""
                      ? "token-rate-error"
                      : undefined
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
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => closeCreate(false)}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  type="submit"
                  data-testid="token-create-submit"
                  disabled={name.trim() === "" || creating}
                >
                  {creating ? t("common.creating") : t("account.tokens.create")}
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <div className="space-y-4">
              <DialogHeader>
                <DialogTitle>{t("account.tokens.revealTitle")}</DialogTitle>
                <DialogDescription>
                  {t("account.tokens.revealWarning")}
                </DialogDescription>
              </DialogHeader>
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
              <DialogFooter>
                <Button
                  type="button"
                  data-testid="token-done"
                  onClick={() => closeCreate(false)}
                >
                  {t("account.tokens.done")}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={editTarget !== null}
        onOpenChange={(open) => {
          if (!open) setEditTarget(null);
        }}
      >
        {editTarget !== null ? (
          <TokenEditDialog
            token={editTarget}
            boards={boards}
            onClose={() => setEditTarget(null)}
            onSaved={() => {
              setEditTarget(null);
              void load();
            }}
          />
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={revokeTarget !== null}
        title={t("account.tokens.revokeConfirmTitle")}
        description={t("account.tokens.revokeConfirmDescription", {
          name: revokeTarget?.name ?? "",
        })}
        confirmLabel={t("account.tokens.revoke")}
        destructive
        onConfirm={() => void revoke()}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title={t("account.tokens.deleteConfirmTitle")}
        description={t("account.tokens.deleteConfirmDescription", {
          name: deleteTarget?.name ?? "",
        })}
        confirmLabel={t("account.tokens.delete")}
        destructive
        onConfirm={() => {
          if (deleteTarget === null) return;
          deleteConfirmedRef.current = true;
          deleteTargetIdRef.current = deleteTarget.id;
          void deleteRevokedToken(deleteTarget);
        }}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        onClosed={() => {
          if (deleteConfirmedRef.current) {
            tokensHeadingRef.current?.focus();
          } else {
            const id = deleteTargetIdRef.current;
            const row = [
              ...document.querySelectorAll<HTMLElement>("[data-token-id]"),
            ].find((element) => element.dataset.tokenId === id);
            row
              ?.querySelector<HTMLButtonElement>('[data-testid="token-delete"]')
              ?.focus();
          }
          deleteConfirmedRef.current = false;
        }}
      />

      <Dialog
        open={pauseTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPauseTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-md" data-testid="token-pause-dialog">
          {pauseTarget !== null ? (
            <PauseReasonDialogBody
              title={t("account.tokens.pauseTitle", {
                name: pauseTarget.name,
              })}
              description={t("account.tokens.pauseDescription")}
              confirmLabel={t("account.tokens.pause")}
              busy={agentBusy}
              testIdPrefix="token-pause"
              onConfirm={(reason) => void pauseToken(pauseTarget, reason)}
              onCancel={() => setPauseTarget(null)}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog
        open={stopAllOpen}
        onOpenChange={(open) => {
          if (!open) setStopAllOpen(false);
        }}
      >
        <DialogContent className="sm:max-w-md" data-testid="stop-all-dialog">
          <PauseReasonDialogBody
            title={t("account.tokens.stopAllConfirmTitle")}
            description={t("account.tokens.stopAllConfirmDescription")}
            confirmLabel={t("account.tokens.stopAll")}
            busy={agentBusy}
            testIdPrefix="stop-all"
            onConfirm={(reason) => void pauseAll(reason)}
            onCancel={() => setStopAllOpen(false)}
          />
        </DialogContent>
      </Dialog>
    </section>
  );
}

function TokenRow({
  token,
  lang,
  busy,
  onPause,
  onResume,
  onRevoke,
  onDelete,
  onEdit,
}: {
  token: UserTokenDto;
  lang: Parameters<typeof formatDateOnly>[1];
  busy: boolean;
  onPause: () => void;
  onResume: () => void;
  onRevoke: () => void;
  onDelete: () => void;
  onEdit: () => void;
}) {
  const { t } = useI18n();
  const expired =
    token.expiresAt !== null &&
    token.expiresAt <= Date.now() &&
    !token.revokedAt;
  const paused = token.paused && token.revokedAt === null && !expired;
  const individual = token.individualPausedAt !== null;
  const stoppedByAll =
    !individual && token.stopAllPausedAt !== null && token.revokedAt === null;
  const status: { label: string; className: string } =
    token.revokedAt !== null
      ? {
          label: t("account.tokens.revoked"),
          className: "text-muted-foreground",
        }
      : expired
        ? {
            label: t("account.tokens.expired"),
            className: "text-warning",
          }
        : paused
          ? {
              label: t("account.tokens.paused"),
              className: "text-warning",
            }
          : {
              label: t("account.tokens.active"),
              className: "text-success",
            };

  return (
    <li
      data-testid="token-row"
      data-token-id={token.id}
      data-paused={paused ? "true" : "false"}
      className="flex items-center gap-3 px-4 py-3"
    >
      <div className="min-w-0 flex-1 space-y-1">
        <p className="flex items-center gap-2 truncate text-ui-body font-medium">
          {token.name}
          <span
            className={cn(
              "shrink-0 text-ui-micro font-medium uppercase tracking-wide",
              status.className,
            )}
          >
            {status.label}
          </span>
          {paused ? (
            <span
              data-testid="token-paused-badge"
              className="shrink-0 rounded-full border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-ui-micro font-medium text-warning"
            >
              {stoppedByAll
                ? t("account.tokens.pausedByStopAll")
                : t("account.tokens.pausedBadge")}
            </span>
          ) : null}
        </p>
        <p className="truncate text-ui-meta text-muted-foreground">
          {t("account.tokens.meta", {
            created: formatDateOnly(token.createdAt, lang),
            used:
              token.lastUsedAt === null
                ? t("account.tokens.neverUsed")
                : formatDateOnly(token.lastUsedAt, lang),
          })}
        </p>
        <p className="truncate text-ui-meta text-muted-foreground">
          {token.expiresAt === null
            ? t("account.tokens.noExpiry")
            : t("account.tokens.expiresOn", {
                date: formatDateOnly(token.expiresAt, lang),
              })}
        </p>
        {paused ? (
          <p
            className="text-ui-meta text-warning"
            data-testid="token-paused-hint"
          >
            {token.individualPausedAt !== null
              ? t("account.tokens.pausedIndividualHint", {
                  date: formatDateOnly(token.individualPausedAt, lang),
                })
              : t("account.tokens.pausedStopAllHint")}
            {token.individualPausedReason
              ? ` — ${token.individualPausedReason}`
              : ""}
          </p>
        ) : null}
        <p
          className="flex flex-wrap gap-1.5 text-ui-meta text-muted-foreground"
          data-testid="token-scope"
        >
          <span
            className="rounded bg-muted px-1.5"
            data-testid="token-effective-scope"
          >
            {t("account.tokens.effectiveScope", {
              scope: t(SCOPE_PRESET_LABELS[token.effectiveTokenScope]),
            })}
          </span>
          <span className="rounded bg-muted px-1.5">
            {token.boardId
              ? t("account.tokens.scopeBoard")
              : t("account.tokens.scopeAllBoards")}
          </span>
          {token.readOnly ? (
            <span className="rounded bg-muted px-1.5">
              {t("account.tokens.scopeReadOnly")}
            </span>
          ) : null}
          {token.trustedCi ? (
            <span className="rounded bg-muted px-1.5">
              {t("account.tokens.trustedCiBadge")}
            </span>
          ) : null}
          {token.rateLimitPerMinute !== null ? (
            <span className="rounded bg-muted px-1.5">
              {t("account.tokens.scopeRate", {
                rate: token.rateLimitPerMinute,
              })}
            </span>
          ) : null}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {token.revokedAt === null ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="token-edit"
              aria-label={`${t("account.tokens.edit")}: ${token.name}`}
              disabled={busy}
              onClick={onEdit}
              className="max-lg:min-h-11 max-lg:min-w-11"
            >
              <Pencil className="h-4 w-4" aria-hidden />
              <span className="hidden sm:inline">
                {t("account.tokens.edit")}
              </span>
            </Button>
            {individual ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="token-resume"
                aria-label={`${t("account.tokens.resume")}: ${token.name}`}
                disabled={busy}
                onClick={onResume}
                className="max-lg:min-h-11 max-lg:min-w-11"
              >
                <CirclePlay className="h-4 w-4" aria-hidden />
                <span className="hidden sm:inline">
                  {t("account.tokens.resume")}
                </span>
              </Button>
            ) : stoppedByAll ? null : (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="token-pause"
                aria-label={`${t("account.tokens.pause")}: ${token.name}`}
                disabled={busy}
                onClick={onPause}
                className="max-lg:min-h-11 max-lg:min-w-11"
              >
                <CirclePause className="h-4 w-4" aria-hidden />
                <span className="hidden sm:inline">
                  {t("account.tokens.pause")}
                </span>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="token-revoke"
              aria-label={`${t("account.tokens.revoke")}: ${token.name}`}
              className="text-danger hover:bg-danger/10 hover:text-(--chip-red) max-lg:min-h-11 max-lg:min-w-11"
              onClick={onRevoke}
            >
              <Ban className="h-4 w-4" aria-hidden />
              <span className="hidden sm:inline">
                {t("account.tokens.revoke")}
              </span>
            </Button>
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="token-delete"
            aria-label={`${t("account.tokens.delete")}: ${token.name}`}
            className="text-danger hover:bg-danger/10 hover:text-(--chip-red) max-lg:min-h-11 max-lg:min-w-11"
            onClick={onDelete}
          >
            <Trash2 className="h-4 w-4" aria-hidden />
            <span className="hidden sm:inline">
              {t("account.tokens.delete")}
            </span>
          </Button>
        )}
      </div>
    </li>
  );
}

/**
 * Shared pause dialog body: a reason field plus the in-flight explanation.
 * Mounted only while its dialog is open, so closing unmounts the draft.
 */
function PauseReasonDialogBody({
  title,
  description,
  confirmLabel,
  busy,
  testIdPrefix,
  onConfirm,
  onCancel,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  busy: boolean;
  testIdPrefix: string;
  onConfirm: (reason: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState("");

  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <CirclePause className="h-4 w-4 text-warning" aria-hidden />
          {title}
        </DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <div className="space-y-1.5">
        <label
          htmlFor={`${testIdPrefix}-reason`}
          className="text-ui-label font-medium text-muted-foreground"
        >
          {t("account.tokens.pauseReasonLabel")}
        </label>
        <Textarea
          id={`${testIdPrefix}-reason`}
          data-testid={`${testIdPrefix}-reason`}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={2}
          maxLength={500}
          placeholder={t("account.tokens.pauseReasonPlaceholder")}
          autoFocus
        />
      </div>
      <p className="rounded-md border bg-muted/30 p-2 text-ui-meta text-muted-foreground">
        {t("account.tokens.pauseSemantics")}
      </p>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          data-testid={`${testIdPrefix}-confirm`}
          disabled={busy}
          onClick={() => onConfirm(reason.trim())}
        >
          {confirmLabel}
        </Button>
      </DialogFooter>
    </div>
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
