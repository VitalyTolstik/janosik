import { describe, expect, it } from "vitest";

import { APP_BASE, appPath, appShareUrl, setAppBase } from "./app-path";

describe("app-path", () => {
  it("exposes the Vite base (root in tests)", () => {
    expect(APP_BASE).toBe("/");
  });

  it("prefixes in-app paths with the base", () => {
    expect(appPath("/board/1")).toBe("/board/1");
    expect(appPath("board/1")).toBe("/board/1");
  });

  it("builds absolute share urls against the current origin", () => {
    expect(appShareUrl("/s/tok")).toBe(`${window.location.origin}/s/tok`);
  });

  it("uses the host base once for both share links and worker assets", () => {
    try {
      setAppBase("/app/");
      expect(appPath("sw.js")).toBe("/app/sw.js");
      expect(appShareUrl("/app/board/1")).toBe(
        `${window.location.origin}/app/board/1`,
      );
    } finally {
      setAppBase("/");
    }
  });

  it.each(["app/", "/app", "//external/", "/a/../", "/app/?key=/"])(
    "rejects a noncanonical base %s",
    (base) =>
      expect(() => setAppBase(base)).toThrow("Invalid application base"),
  );
});
