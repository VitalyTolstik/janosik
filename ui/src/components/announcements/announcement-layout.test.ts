import { describe, expect, it } from "vitest";

import { clampToastTopBase, toastRegionMaxHeight } from "./announcement-layout";

describe("notification surface layout", () => {
  it("keeps a toast card on screen when measured chrome is unexpectedly tall", () => {
    expect(clampToastTopBase(1200, 390)).toBe(214);
    expect(clampToastTopBase(182, 390)).toBe(182);
    expect(clampToastTopBase(-10, 390)).toBe(-10);
    expect(toastRegionMaxHeight(390, 1200)).toBeGreaterThanOrEqual(80);
    expect(toastRegionMaxHeight(390, 174)).toBe(120);
  });
});
