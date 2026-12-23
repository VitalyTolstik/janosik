import {
  API_TOKEN_NAME_MAX,
  API_TOKEN_RATE_MIN,
  SCOPE_PRESETS,
  type CreateUserTokenResponse,
  type ScopePreset,
  type UpdateUserTokenRequest,
  type UserTokenDto,
} from "@janosik/shared";
import { useState, type FormEvent } from "react";

import { api } from "@/api/client";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select-field";
import { useI18n } from "@/i18n";
import { useBoard } from "@/store/BoardContext";
import { budget, MAX_BUDGET, scopeLabels } from "./key-model";

export function KeyForm({
  token,
  busy,
  onCancel,
  onSave,
}: {
  token?: UserTokenDto;
  busy: boolean;
  onCancel: () => void;
  onSave: (save: () => Promise<CreateUserTokenResponse | UserTokenDto>) => void;
}) {
  const { t } = useI18n();
  const { board, boards } = useBoard();
  const [name, setName] = useState(token?.name ?? "");
  const [boardId, setBoardId] = useState(
    token ? (token.boardId ?? "") : (board?.id ?? boards[0]?.id ?? ""),
  );
  const [scope, setScope] = useState<ScopePreset>(
    token?.effectiveTokenScope ?? "observer",
  );
  const [days, setDays] = useState("30");
  const [rate, setRate] = useState(String(token ? budget(token) : 120));
  const units = Number(rate);
  const valid =
    Number.isInteger(units) &&
    units >= API_TOKEN_RATE_MIN &&
    units <= MAX_BUDGET;

  const choices = boards.map(({ id, title }) => ({ value: id, label: title }));
  // Existing global and unavailable scopes can be preserved without making
  // them selectable when granting new access.
  if (token && !choices.some(({ value }) => value === token.boardId)) {
    choices.unshift({
      value: token.boardId ?? "",
      label: t(
        token.boardId === null
          ? "account.tokens.boardAll"
          : "desktop.keys.unavailableBoard",
      ),
    });
  }
  const scopeFields = { scopePreset: scope, readOnly: scope === "observer" };
  const patch: UpdateUserTokenRequest = {};
  if (token) {
    if (token.name !== name.trim()) patch.name = name.trim();
    if ((token.boardId ?? "") !== boardId) patch.boardId = boardId;
    if (budget(token) !== units) patch.rateLimitPerMinute = units;
    if (token.effectiveTokenScope !== scope) Object.assign(patch, scopeFields);
    // Trust belongs to the original grant. Do not carry it to another
    // board or leave a reduced grant able to bypass approvals.
    const reduced =
      SCOPE_PRESETS.indexOf(scope) <
      SCOPE_PRESETS.indexOf(token.effectiveTokenScope);
    if (token.trustedCi && (reduced || patch.boardId !== undefined)) {
      patch.trustedCi = false;
    }
  }
  const disabled =
    busy ||
    !valid ||
    !name.trim() ||
    !choices.some(({ value }) => value === boardId) ||
    (token && Object.keys(patch).length === 0);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    if (token) {
      onSave(() => api.updateToken(token.id, patch));
    } else {
      onSave(() =>
        api.createToken({
          name: name.trim(),
          boardId,
          ...scopeFields,
          rateLimitPerMinute: units,
          expiresAt: new Date(
            Date.now() + Number(days) * 86_400_000,
          ).toISOString(),
        }),
      );
    }
  }

  return (
    <form noValidate onSubmit={submit} className="space-y-5">
      <fieldset
        disabled={busy}
        className="grid min-w-0 grid-cols-1 gap-4 text-ui-label font-medium"
      >
        <div className="space-y-1.5">
          <label htmlFor="key-client">{t("desktop.keys.client")}</label>
          <Input
            id="key-client"
            data-workspace-initial-focus=""
            data-testid="desktop-key-name"
            value={name}
            required
            autoComplete="off"
            maxLength={API_TOKEN_NAME_MAX}
            placeholder={t("desktop.keys.example")}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="key-board">{t("agents.filters.board")}</label>
          <SelectField
            id="key-board"
            testId="desktop-key-board"
            options={choices}
            value={boardId}
            onChange={setBoardId}
            disabled={busy}
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="key-preset">{t("desktop.keys.access")}</label>
          <SelectField<ScopePreset>
            id="key-preset"
            testId="desktop-key-preset"
            value={scope}
            options={SCOPE_PRESETS.map((value) => ({
              value,
              label: t(scopeLabels[value]),
            }))}
            onChange={setScope}
            disabled={busy}
          />
          <p aria-live="polite" className="font-normal text-muted-foreground">
            {t(`desktop.keys.${scope}`)}
          </p>
          {token?.trustedCi && (
            <p
              className="rounded-md bg-warning/10 p-2 text-warning"
              role="status"
            >
              {t(
                patch.trustedCi === false
                  ? "desktop.keys.clearTrust"
                  : "desktop.keys.trusted",
              )}
            </p>
          )}
        </div>
        <div className="space-y-1.5">
          <div className="grid gap-3 sm:grid-flow-col sm:auto-cols-fr">
            {!token && (
              <div className="space-y-1.5">
                <label htmlFor="key-expiry">
                  {t("account.tokens.expiryLabel")}
                </label>
                <SelectField
                  id="key-expiry"
                  testId="desktop-key-expiry"
                  value={days}
                  options={[
                    { value: "30", label: t("account.tokens.expiry30") },
                    { value: "90", label: t("account.tokens.expiry90") },
                    { value: "365", label: t("account.tokens.expiry365") },
                  ]}
                  onChange={setDays}
                  disabled={busy}
                />
              </div>
            )}
            <div className="space-y-1.5">
              <label htmlFor="key-budget">{t("desktop.keys.budget")}</label>
              <Input
                type="number"
                inputMode="numeric"
                id="key-budget"
                data-testid="desktop-key-rate"
                required
                min={API_TOKEN_RATE_MIN}
                max={MAX_BUDGET}
                step={1}
                invalid={!valid}
                aria-describedby="budget-hint"
                value={rate}
                onChange={(event) => setRate(event.target.value)}
              />
            </div>
          </div>
          <p
            id="budget-hint"
            className={
              valid ? "font-normal text-muted-foreground" : "text-danger"
            }
          >
            {valid
              ? t("desktop.keys.budgetHint")
              : t("account.tokens.rateInvalid", {
                  min: API_TOKEN_RATE_MIN,
                  max: MAX_BUDGET,
                })}
          </p>
        </div>
      </fieldset>
      <DialogFooter className="sticky bottom-0 flex-wrap border-t bg-surface py-3">
        <Button
          type="button"
          disabled={busy}
          variant="outline"
          onClick={onCancel}
        >
          {t("common.cancel")}
        </Button>
        <Button
          type="submit"
          disabled={disabled}
          data-testid="desktop-key-submit"
        >
          {t(token ? "account.tokens.editSave" : "account.tokens.create")}
        </Button>
      </DialogFooter>
    </form>
  );
}
