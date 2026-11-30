import { describe, expect, it } from "vitest";

import {
  announcementAvailableHeight,
  clampToastTopBase,
  shouldCollapseAnnouncements,
} from "./announcement-layout";

describe("notification surface layout", () => {
  it("keeps a toast on screen when measured chrome is unexpectedly tall", () => {
    expect(clampToastTopBase(1200, 390)).toBe(270);
    expect(clampToastTopBase(182, 390)).toBe(182);
    expect(clampToastTopBase(-10, 390)).toBe(-10);
  });

  it("collapses announcements on a short landscape viewport", () => {
    expect(
      shouldCollapseAnnouncements({
        viewportHeight: 390,
        toastBottom: 0,
        topBase: 182,
      }),
    ).toBe(false);
    expect(
      shouldCollapseAnnouncements({
        viewportHeight: 390,
        toastBottom: 260,
        topBase: 182,
      }),
    ).toBe(true);
    expect(
      shouldCollapseAnnouncements({
        viewportHeight: 390,
        toastBottom: 302,
        topBase: 182,
      }),
    ).toBe(true);
  });

  it("does not collapse a portrait viewport with four toasts", () => {
    expect(
      shouldCollapseAnnouncements({
        viewportHeight: 844,
        toastBottom: 621,
        topBase: 283,
      }),
    ).toBe(false);
    expect(
      announcementAvailableHeight({
        viewportHeight: 844,
        toastBottom: 621,
        topBase: 283,
      }),
    ).toBe(191);
  });
});
