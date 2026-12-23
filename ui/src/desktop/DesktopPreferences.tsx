import { BoardAppearanceMenu } from "@/components/board/BoardAppearanceMenu";
import { useBoardState } from "@/store/BoardContext";
import { Monitor, Moon, Sun } from "lucide-react";
import type { ReactNode } from "react";

import { BackgroundSwitcher } from "@/components/BackgroundSwitcher";
import { TimeFormatSwitcher } from "@/components/TimeFormatSwitcher";
import { Button } from "@/components/ui/button";
import type { useDesktopTheme } from "./use-desktop-theme";
import { useI18n } from "@/i18n";
import { controlCopy } from "./control-copy";

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3">
      <span className="text-ui-body font-medium">{label}</span>
      {children}
    </div>
  );
}

export function DesktopPreferences({
  choice,
  choose,
}: ReturnType<typeof useDesktopTheme>) {
  const { t, lang, setLang } = useI18n();
  const { board } = useBoardState();
  const themes = [
    ["light", Sun, t("account.prefs.themeLight")],
    ["dark", Moon, t("account.prefs.themeDark")],
    ["system", Monitor, controlCopy[lang].system],
  ] as const;
  return (
    <section
      className="divide-y rounded-lg border bg-muted/30 px-4"
      data-testid="account-preferences"
    >
      <Row label={t("account.prefs.theme")}>
        <div
          role="group"
          aria-label={t("account.prefs.theme")}
          className="flex flex-wrap gap-0.5 rounded-lg border p-0.5"
        >
          {themes.map(([value, Icon, label]) => (
            <Button
              key={value}
              type="button"
              size="sm"
              className="gap-1.5 px-2"
              variant={choice === value ? "default" : "ghost"}
              aria-pressed={choice === value}
              data-testid={`pref-theme-${value}`}
              onClick={() => choose(value)}
            >
              <Icon aria-hidden />
              {label}
            </Button>
          ))}
        </div>
      </Row>
      <Row label={t("account.prefs.background")}>
        <BackgroundSwitcher variant="row" />
      </Row>
      {board && (
        <div className="py-1">
          <BoardAppearanceMenu showLabel testId="board-appearance-action" />
        </div>
      )}
      <Row label={t("account.prefs.language")}>
        <div
          role="group"
          aria-label={t("lang.aria")}
          data-testid="pref-language"
          className="flex flex-wrap gap-0.5 rounded-lg border p-0.5"
        >
          {(["en", "ru"] as const).map((value) => (
            <Button
              key={value}
              type="button"
              size="sm"
              lang={value}
              variant={lang === value ? "default" : "ghost"}
              aria-pressed={lang === value}
              onClick={() => setLang(value)}
            >
              {value === "en" ? "English" : "Русский"}
            </Button>
          ))}
        </div>
      </Row>
      <Row label={t("account.prefs.timeFormat")}>
        <TimeFormatSwitcher variant="row" />
      </Row>
    </section>
  );
}
