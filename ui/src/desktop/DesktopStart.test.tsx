import { render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { afterEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/i18n";
import en from "@/locales/en/translation.json";
import ru from "@/locales/ru/translation.json";

import { DesktopStart } from "./DesktopStart";

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  ["en", "Opening your local workspace"],
  ["ru", "Открываем локальные доски"],
])(
  "shows the %s desktop startup without contacting a server",
  async (lng, text) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const i18n = createInstance();
    await i18n.init({
      lng,
      resources: { en: { translation: en }, ru: { translation: ru } },
    });

    render(
      <I18nProvider i18n={i18n}>
        <DesktopStart />
      </I18nProvider>,
    );
    expect(
      screen.getByRole("heading", { name: "Janosik Desktop" }),
    ).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(text);
    expect(fetch).not.toHaveBeenCalled();
  },
);
