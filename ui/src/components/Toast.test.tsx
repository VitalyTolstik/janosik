import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ToastProvider, useToast } from "@/components/Toast";
import { I18nProvider } from "@/i18n";

const DISMISS_AFTER_MS = 4500;

function Trigger() {
  const toast = useToast();
  return (
    <>
      <button type="button" onClick={() => toast.success("Board saved")}>
        push
      </button>
      <button
        type="button"
        onClick={() => toast.success("Label updated", { key: "labels:card-1" })}
      >
        push keyed
      </button>
      <button type="button" onClick={() => toast.clear("labels:card-1")}>
        clear keyed
      </button>
      <button type="button" onClick={() => toast.error("Offline")}>
        push error
      </button>
      <button type="button" onClick={() => toast.warning("Careful")}>
        push warning
      </button>
      <button type="button" onClick={() => toast.info("FYI")}>
        push info
      </button>
    </>
  );
}

function renderToasts() {
  return render(
    <I18nProvider>
      <ToastProvider>
        <Trigger />
      </ToastProvider>
    </I18nProvider>,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Toast", () => {
  it("shows the message in a status card inside the notifications region", () => {
    renderToasts();
    fireEvent.click(screen.getByRole("button", { name: "push" }));

    expect(
      screen.getByRole("region", { name: "Notifications" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Board saved");
    expect(screen.getByRole("status")).toHaveTextContent("Success");
    // The empty region area and gaps stay click-through; cards are interactive.
    expect(
      screen.getByRole("region", { name: "Notifications" }).className,
    ).toContain("pointer-events-none");
    expect(screen.getByTestId("toast").className).toContain(
      "pointer-events-auto",
    );
  });

  it("keeps a single toast out of a scroll container so its shadow is not clipped", () => {
    renderToasts();
    fireEvent.click(screen.getByRole("button", { name: "push" }));

    const region = screen.getByRole("region", { name: "Notifications" });
    // A scroll container clips the card shadow at its edges; a lone toast
    // must keep the soft bottom-left corner visible.
    expect(region.className).toContain("overflow-visible");
    expect(region.className).not.toContain("overflow-y-auto");
  });

  it("renders all four tone titles with the caller's message", () => {
    renderToasts();
    fireEvent.click(screen.getByRole("button", { name: "push" }));
    fireEvent.click(screen.getByRole("button", { name: "push error" }));
    fireEvent.click(screen.getByRole("button", { name: "push warning" }));
    fireEvent.click(screen.getByRole("button", { name: "push info" }));

    expect(
      screen.getByRole("heading", { name: "Success" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Error" })).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Warning" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Info" })).toBeInTheDocument();
    // Every card keeps the historic status role so existing board/e2e
    // helpers find it; errors/warnings still interrupt via assertive live.
    expect(screen.getAllByRole("status")).toHaveLength(4);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByText("Offline").closest("[role=status]"),
    ).toHaveAttribute("data-variant", "error");
    expect(
      screen.getByText("Offline").closest("[role=status]"),
    ).toHaveAttribute("aria-live", "assertive");
    expect(
      screen.getByText("Board saved").closest("[role=status]"),
    ).toHaveAttribute("aria-live", "polite");
  });

  it("puts the newest toast first so the stack grows downward", () => {
    renderToasts();
    fireEvent.click(screen.getByRole("button", { name: "push info" }));
    fireEvent.click(screen.getByRole("button", { name: "push" }));

    const region = screen.getByRole("region", { name: "Notifications" });
    const cards = within(region).getAllByTestId("toast");
    expect(cards[0]).toHaveTextContent("Board saved");
    expect(cards[1]).toHaveTextContent("FYI");
  });

  it("anchors the stack top-right below the header and the phone sheet close button", () => {
    renderToasts();

    const region = screen.getByRole("region", { name: "Notifications" });
    expect(region.className).toContain("janosik-toast-region");
    expect(region.className).toContain("fixed");
    expect(region.className).toContain("right-");
    expect(region.className).toContain("flex-col");
    expect(region.className).toContain("z-[60]");
    expect(region.className).toContain(
      "left-[max(1rem,env(safe-area-inset-left))]",
    );
    expect(region.className).toContain(
      "right-[max(1rem,env(safe-area-inset-right))]",
    );
    expect(region.className).not.toContain("bottom-");
    // The top offset follows the measured header + board toolbar, with the
    // agent sheet header as a larger inset when the sheet is open.
    expect(region.style.top).toContain("1rem");
    expect(region.style.top).toContain("env(safe-area-inset-top)");
    expect(region.style.top).toContain("var(--janosik-toast-top-base");
    expect(region.style.top).toContain("var(--janosik-toast-top-inset");
    // The short-viewport cap leaves a compact announcement pill below the
    // scrolling toast stack.
    expect(region.style.maxHeight).toContain("4.5rem");
    expect(region.style.maxHeight).toContain("100dvh");
    // The provider publishes the measured chrome bottom for the announcement
    // stack and for the toast's own top: no hard-coded 232/112 px.
    expect(
      document.documentElement.style.getPropertyValue(
        "--janosik-toast-top-base",
      ),
    ).toMatch(/px$/);
  });

  it("auto-dismisses after 4.5 seconds", () => {
    renderToasts();
    fireEvent.click(screen.getByRole("button", { name: "push" }));

    act(() => vi.advanceTimersByTime(DISMISS_AFTER_MS - 1));
    expect(screen.getByText("Board saved")).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText("Board saved")).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes immediately from the labelled close button", () => {
    renderToasts();
    fireEvent.click(screen.getByRole("button", { name: "push" }));

    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss notification" }),
    );
    expect(screen.queryByText("Board saved")).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps one toast per key and re-announces a fresh node", () => {
    renderToasts();
    const push = screen.getByRole("button", { name: "push keyed" });
    fireEvent.click(push);
    const first = screen.getByRole("status");
    expect(first).toHaveTextContent("Label updated");

    fireEvent.click(screen.getByRole("button", { name: "clear keyed" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);

    fireEvent.click(push);
    const second = screen.getByRole("status");
    expect(second).toHaveTextContent("Label updated");
    expect(first.isSameNode(second)).toBe(false);

    fireEvent.click(push);
    const third = screen.getByRole("status");
    expect(third.isSameNode(second)).toBe(false);
    expect(screen.getAllByRole("status")).toHaveLength(1);
    // Only the replacement timer remains; the replaced 4.5 s timer is gone.
    expect(vi.getTimerCount()).toBe(1);
  });

  it("keeps unkeyed successes and errors additive", () => {
    renderToasts();
    fireEvent.click(screen.getByRole("button", { name: "push" }));
    fireEvent.click(screen.getByRole("button", { name: "push" }));
    fireEvent.click(screen.getByRole("button", { name: "push error" }));
    fireEvent.click(screen.getByRole("button", { name: "push error" }));
    expect(screen.getAllByRole("status")).toHaveLength(4);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getAllByText("Board saved")).toHaveLength(2);
    expect(screen.getAllByText("Offline")).toHaveLength(2);
  });

  it("clear cancels the old timer", () => {
    renderToasts();
    const push = screen.getByRole("button", { name: "push keyed" });
    fireEvent.click(push);
    act(() => vi.advanceTimersByTime(DISMISS_AFTER_MS - 500));
    fireEvent.click(screen.getByRole("button", { name: "clear keyed" }));
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(500));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    fireEvent.click(push);
    act(() => vi.advanceTimersByTime(DISMISS_AFTER_MS - 1));
    expect(screen.getByRole("status")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("manual close cancels the keyed timer and a new push survives", () => {
    renderToasts();
    const push = screen.getByRole("button", { name: "push keyed" });
    fireEvent.click(push);
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss notification" }),
    );
    expect(vi.getTimerCount()).toBe(0);
    fireEvent.click(push);
    act(() => vi.advanceTimersByTime(DISMISS_AFTER_MS - 1));
    expect(screen.getByRole("status")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("auto-dismisses a keyed toast and allows a fresh push", () => {
    renderToasts();
    const push = screen.getByRole("button", { name: "push keyed" });
    fireEvent.click(push);
    act(() => vi.advanceTimersByTime(DISMISS_AFTER_MS));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
    fireEvent.click(push);
    expect(screen.getByRole("status")).toHaveTextContent("Label updated");
  });
});
