import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText, copyTextWithTextarea } from "./clipboard";

const clipboardDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);
const execCommandDescriptor = Object.getOwnPropertyDescriptor(
  document,
  "execCommand",
);

function setClipboard(value: { writeText: (text: string) => Promise<void> }) {
  Object.defineProperty(navigator, "clipboard", {
    value,
    configurable: true,
  });
}

afterEach(() => {
  if (clipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  if (execCommandDescriptor) {
    Object.defineProperty(document, "execCommand", execCommandDescriptor);
  } else {
    Reflect.deleteProperty(document, "execCommand");
  }
  vi.restoreAllMocks();
});

describe("copyText", () => {
  it("uses the async Clipboard API when it succeeds", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });

    await expect(copyText("JC-001 link")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledExactlyOnceWith("JC-001 link");
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("falls back to a hidden textarea when the Clipboard API is denied", async () => {
    const writeText = vi
      .fn()
      .mockRejectedValue(new Error("NotAllowedError: Write permission denied"));
    setClipboard({ writeText });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });

    await expect(copyText("JC-002 link")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledOnce();
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(document.querySelector("textarea[aria-hidden='true']")).toBeNull();
  });

  it("restores focus to the control that started the fallback", () => {
    Object.defineProperty(document, "execCommand", {
      value: vi.fn(() => true),
      configurable: true,
    });
    const button = document.createElement("button");
    document.body.appendChild(button);
    button.focus();

    expect(copyTextWithTextarea("JC-004")).toBe(true);
    expect(document.activeElement).toBe(button);
    button.remove();
  });

  it("selects the fallback textarea inside the calling dialog's focus scope", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const button = document.createElement("button");
    dialog.append(button);
    document.body.append(dialog);
    button.focus();
    const execCommand = vi.fn(() => {
      const target = document.activeElement;
      return target instanceof HTMLTextAreaElement && dialog.contains(target);
    });
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });

    expect(copyTextWithTextarea("Epic link")).toBe(true);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(document.activeElement).toBe(button);
    expect(dialog.querySelector("textarea")).toBeNull();
    dialog.remove();
  });

  it("returns false instead of throwing when both paths fail", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    setClipboard({ writeText });
    Object.defineProperty(document, "execCommand", {
      value: vi.fn(() => false),
      configurable: true,
    });

    await expect(copyText("JC-003 link")).resolves.toBe(false);
  });
});
