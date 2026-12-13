import fs from "node:fs";
import { version } from "../../package.json";
import {
  API_VERSION,
  SERVER_VERSION,
  readServerVersion,
} from "./server-version";

describe("server version", () => {
  it("reads the package version independently from the API major", () => {
    expect(SERVER_VERSION).toBe(version);
    expect(API_VERSION).toBe("1");
  });

  it.each(["{}", "null", "{", '{"version":42}', '{"version":"  "}'])(
    "fails on a damaged manifest instead of inventing a version (%s)",
    (raw) => {
      const read = jest.spyOn(fs, "readFileSync").mockReturnValueOnce(raw);
      try {
        expect(readServerVersion).toThrow();
      } finally {
        read.mockRestore();
      }
    },
  );
});
