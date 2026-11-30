import { afterEach, describe, expect, it, vi } from "vitest";

import { hasSessionHint, setSessionHint } from "@/auth/session-hint";

/**
 * The hint only picks the boot skeleton; authorization still comes from the
 * refresh cookie. It must tolerate storage being unavailable.
 */
describe("session hint", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("round-trips the returning-user flag", () => {
    expect(hasSessionHint()).toBe(false);
    setSessionHint(true);
    expect(hasSessionHint()).toBe(true);
    setSessionHint(false);
    expect(hasSessionHint()).toBe(false);
  });

  it("falls back to a first-visit boot when storage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });

    expect(hasSessionHint()).toBe(false);
    expect(() => setSessionHint(true)).not.toThrow();
  });
});
