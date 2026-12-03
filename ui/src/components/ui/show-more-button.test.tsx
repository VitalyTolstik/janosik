import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ShowMoreButton } from "@/components/ui/show-more-button";
import { I18nProvider } from "@/i18n";
import { defaultI18n, ensureLocale } from "@/i18n/i18n";

describe("ShowMoreButton", () => {
  beforeEach(async () => {
    await ensureLocale("en");
    await defaultI18n.changeLanguage("en");
  });

  it("uses the shared EN/RU label and calls the page handler", async () => {
    const onClick = vi.fn();
    const view = render(
      <I18nProvider>
        <ShowMoreButton testId="show-more" onClick={onClick} />
      </I18nProvider>,
    );

    const button = screen.getByTestId("show-more");
    expect(button).toHaveTextContent("Show more");
    await userEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    view.unmount();

    await ensureLocale("ru");
    await defaultI18n.changeLanguage("ru");
    render(
      <I18nProvider>
        <ShowMoreButton testId="show-more-ru" onClick={onClick} />
      </I18nProvider>,
    );
    expect(screen.getByTestId("show-more-ru")).toHaveTextContent(
      "Показать больше",
    );
    await defaultI18n.changeLanguage("en");
  });

  it("disables the control and announces loading", () => {
    render(
      <I18nProvider>
        <ShowMoreButton testId="show-more" onClick={vi.fn()} loading />
      </I18nProvider>,
    );

    const button = screen.getByTestId("show-more");
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveTextContent("Show more");
  });
});
