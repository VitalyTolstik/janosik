import axe from "axe-core";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  AppBootSkeleton,
  BootUnavailable,
} from "@/components/auth/BootSkeleton";
import { I18nProvider } from "@/i18n";

/**
 * JC-023 boot placeholder accessibility: one busy region with one status
 * label, no focusable content, and a clear text state when the refresh cannot
 * establish a session.
 */

async function axeViolations(context: Element | Document) {
  const results = await axe.run(context, {
    rules: {
      // jsdom has no paint; theme pairs are checked by theme-contrast tests.
      "color-contrast": { enabled: false },
    },
  });
  return results.violations;
}

function expectNoFocusableContent(root: HTMLElement) {
  expect(
    root.querySelectorAll(
      'a,button,input,select,textarea,[tabindex]:not([tabindex="-1"])',
    ),
  ).toHaveLength(0);
}

describe("AppBootSkeleton", () => {
  it("reserves the app shell with one busy region and no focus capture", async () => {
    render(
      <I18nProvider>
        <AppBootSkeleton variant="app" />
      </I18nProvider>,
    );

    const skeleton = screen.getByTestId("app-boot-skeleton");
    expect(skeleton).toHaveAttribute("data-variant", "app");
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: "Loading your workspace",
      }),
    ).toBeInTheDocument();
    const region = screen.getByTestId("app-boot-skeleton-region");
    expect(region).toHaveAttribute("aria-busy", "true");
    const status = within(region).getByRole("status");
    expect(status).toHaveTextContent("Loading…");
    expect(status).toHaveAttribute("aria-busy", "false");
    expect(screen.getAllByTestId("board-skeleton-column")).toHaveLength(4);
    expectNoFocusableContent(region);
    expect(await axeViolations(skeleton)).toEqual([]);
  });

  it("keeps the first-visit variant neutral and axe clean", async () => {
    render(
      <I18nProvider>
        <AppBootSkeleton variant="neutral" />
      </I18nProvider>,
    );

    const skeleton = screen.getByTestId("app-boot-skeleton");
    expect(skeleton).toHaveAttribute("data-variant", "neutral");
    const region = screen.getByTestId("app-boot-skeleton-region");
    expect(region).toHaveAttribute("aria-busy", "true");
    expect(within(region).getByRole("status")).toHaveTextContent("Loading…");
    expect(screen.queryAllByTestId("board-skeleton-column")).toHaveLength(0);
    expectNoFocusableContent(region);
    expect(await axeViolations(skeleton)).toEqual([]);
  });
});

describe("BootUnavailable", () => {
  it.each([
    ["offline", "Can't reach the server"],
    ["server", "The server is temporarily unavailable"],
    ["timeout", "The server is taking too long to respond"],
  ] as const)(
    "explains the %s case and offers a retry",
    async (reason, title) => {
      const retry = vi.fn();
      render(
        <I18nProvider>
          <BootUnavailable reason={reason} onRetry={retry} />
        </I18nProvider>,
      );

      const panel = screen.getByTestId("app-boot-unavailable");
      expect(
        within(panel).getByRole("heading", { name: title }),
      ).toBeInTheDocument();
      expect(within(panel).getByRole("alert")).toBeInTheDocument();
      const button = within(panel).getByRole("button", { name: "Retry" });
      button.click();
      expect(retry).toHaveBeenCalledTimes(1);
      expect(await axeViolations(panel)).toEqual([]);
    },
  );
});
