import { useRef } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { useToolbarScrollHint } from "./useToolbarScrollHint";

function Editor() {
  const ref = useRef<HTMLDivElement>(null);
  useToolbarScrollHint(ref);
  return <div ref={ref} data-testid="editor" />;
}

function makeToolbar(scrollWidth: number) {
  const toolbar = document.createElement("div");
  toolbar.className = "janosik-mdx-toolbar";
  Object.defineProperties(toolbar, {
    scrollWidth: { configurable: true, value: scrollWidth },
    clientWidth: { value: 100 },
  });
  return toolbar;
}

afterEach(() => vi.unstubAllGlobals());

it("tracks scroll edges, resize and content width changes without observing its own attributes", async () => {
  const resizeCallbacks: Array<() => void> = [];
  class MockResizeObserver {
    constructor(update: () => void) {
      resizeCallbacks.push(update);
    }
    observe = vi.fn();
    disconnect = vi.fn();
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  render(<Editor />);
  const toolbar = makeToolbar(180);
  await act(async () => screen.getByTestId("editor").append(toolbar));

  expect(toolbar).toHaveAttribute("data-scroll-start", "true");
  expect(toolbar).toHaveAttribute("data-scroll-end", "false");
  toolbar.scrollLeft = 80;
  fireEvent.scroll(toolbar);
  expect(toolbar).toHaveAttribute("data-scroll-start", "false");
  expect(toolbar).toHaveAttribute("data-scroll-end", "true");

  Object.defineProperty(toolbar, "scrollWidth", { value: 240 });
  await act(async () => toolbar.append(document.createElement("button")));
  expect(toolbar).toHaveAttribute("data-scroll-end", "false");

  toolbar.scrollLeft = 0;
  Object.defineProperty(toolbar, "scrollWidth", { value: 100 });
  act(() => resizeCallbacks[0]?.());
  expect(toolbar).toHaveAttribute("data-scroll-start", "true");
  expect(toolbar).toHaveAttribute("data-scroll-end", "true");
  expect(resizeCallbacks).toHaveLength(1);
});

it("detaches when removed, follows the replacement, and cleans up on unmount", async () => {
  const disconnect = vi.fn();
  class MockResizeObserver {
    observe = vi.fn();
    disconnect = disconnect;
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  const { unmount } = render(<Editor />);
  const wrapper = screen.getByTestId("editor");
  const original = makeToolbar(180);
  const replacement = makeToolbar(200);

  await act(async () => wrapper.append(original));
  await act(async () => original.remove());
  expect(disconnect).toHaveBeenCalledTimes(1);

  original.scrollLeft = 80;
  fireEvent.scroll(original);
  expect(original).toHaveAttribute("data-scroll-end", "false");

  await act(async () => wrapper.append(replacement));
  replacement.scrollLeft = 100;
  fireEvent.scroll(replacement);
  expect(replacement).toHaveAttribute("data-scroll-end", "true");

  unmount();
  expect(disconnect).toHaveBeenCalledTimes(2);
  replacement.scrollLeft = 0;
  fireEvent.scroll(replacement);
  expect(replacement).toHaveAttribute("data-scroll-end", "true");
});
