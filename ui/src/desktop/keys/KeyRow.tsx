import type { UserTokenDto } from "@janosik/shared";
import { Ban, CirclePause, CirclePlay, Pencil, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { formatDateOnly, useI18n } from "@/i18n";
import { budget, live, scopeLabels, type KeyAction } from "./key-model";

export function KeyRow({
  token,
  boardName,
  busy,
  now,
  onOpen,
  onPause,
}: {
  token: UserTokenDto;
  boardName: string;
  busy: boolean;
  now: number;
  onOpen: (action: KeyAction) => void;
  onPause: () => void;
}) {
  const { t, lang } = useI18n();
  const active = live(token, now);
  const end = token.revokedAt ?? token.expiresAt;
  const individual = token.individualPausedAt !== null;
  const grouped = token.stopAllPausedAt !== null;
  const pause = grouped
    ? t(individual ? "desktop.keys.resumeKey" : "desktop.keys.pauseKey")
    : t(individual ? "account.tokens.resume" : "account.tokens.pause");
  const PauseIcon = individual ? CirclePlay : CirclePause;
  const label = (action: string) =>
    t("desktop.keys.action", { action, name: token.name });
  return (
    <li
      data-testid="desktop-key-row"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 py-4"
    >
      <div className="min-w-0 flex-[1_1_22rem] space-y-1">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-meta font-medium">
          <h3 className="wrap-anywhere text-ui-body font-semibold">
            {token.name}
          </h3>
          {token.trustedCi && (
            <span
              className="rounded bg-warning/10 px-1.5 py-0.5 text-warning"
              title={t("desktop.keys.trusted")}
            >
              {t("account.tokens.trustedCiBadge")}
            </span>
          )}
          {!active ? (
            <span className="text-muted-foreground">
              {t(
                token.revokedAt !== null
                  ? "account.tokens.revoked"
                  : "account.tokens.expired",
              )}
            </span>
          ) : (
            <>
              {individual && (
                <span className="text-warning">
                  {t("desktop.keys.individual")}
                </span>
              )}
              {grouped && (
                <span className="text-warning">{t("desktop.keys.bulk")}</span>
              )}
              {!individual && !grouped && (
                <span className="text-success">
                  {t("account.tokens.active")}
                </span>
              )}
            </>
          )}
        </div>
        <p className="wrap-anywhere text-ui-label text-muted-foreground">
          <span className="text-foreground">
            {t(scopeLabels[token.effectiveTokenScope])}
          </span>
          {" · "}
          {boardName}
          {" · "}
          <span title={t("desktop.keys.budgetHint")}>
            {t("account.tokens.scopeRate", { rate: budget(token) })}
          </span>
          {" · "}
          {end === null
            ? t("account.tokens.noExpiry")
            : t(
                active
                  ? "account.tokens.expiresOn"
                  : "desktop.keys.inactiveSince",
                { date: formatDateOnly(end, lang) },
              )}
        </p>
        <p className="text-ui-meta text-muted-foreground">
          {t("account.tokens.meta", {
            created: formatDateOnly(token.createdAt, lang),
            used:
              token.lastUsedAt === null
                ? t("account.tokens.neverUsed")
                : formatDateOnly(token.lastUsedAt, lang),
          })}
        </p>
      </div>
      {active && (
        <div className="flex flex-wrap items-center gap-1">
          <Button
            type="button"
            disabled={busy}
            size="sm"
            variant="outline"
            className="max-lg:min-h-11"
            aria-label={label(pause)}
            onClick={onPause}
            data-testid="desktop-key-pause"
          >
            <PauseIcon aria-hidden />
            {pause}
          </Button>
          {(
            [
              ["edit", Pencil, t("account.tokens.edit")],
              ["replace", RefreshCw, t("account.tokens.replace")],
              ["revoke", Ban, t("account.tokens.revoke")],
            ] as const
          ).map(([kind, Icon, title]) => (
            <Button
              type="button"
              key={kind}
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:text-foreground max-lg:size-11 data-[danger=true]:text-danger data-[danger=true]:hover:bg-danger/10"
              data-danger={kind === "revoke"}
              title={title}
              aria-label={label(title)}
              data-testid={`desktop-key-${kind}`}
              disabled={busy}
              onClick={() => onOpen({ kind, token })}
            >
              <Icon aria-hidden />
            </Button>
          ))}
        </div>
      )}
    </li>
  );
}
