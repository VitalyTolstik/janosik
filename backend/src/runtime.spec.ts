import type { RuntimeHost } from "./runtime";

describe("runtime entry point", () => {
  it("can load and reject an incomplete host without initializing the server", async () => {
    const loadServer = jest.fn(() => {
      throw new Error("Unexpected bootstrap import");
    });
    jest.doMock("./bootstrap", loadServer);
    try {
      const { createRuntime } = await import("./runtime");
      await expect(
        createRuntime({ mode: "extended" } as RuntimeHost),
      ).rejects.toThrow("requires a policy module");
      await expect(
        createRuntime({ mode: "other" } as unknown as RuntimeHost),
      ).rejects.toThrow("Choose standalone or extended");
      expect(loadServer).not.toHaveBeenCalled();
    } finally {
      jest.dontMock("./bootstrap");
    }
  });
});
